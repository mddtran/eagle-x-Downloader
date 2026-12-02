(function () {
let lib = null;
const loaders = [
  () => require('./js/fetcher'),
  () => require(require('path').join(__dirname, 'js', 'fetcher')),
  () => require(require('path').join(eagle.plugin.path, 'js', 'fetcher')),
];
const loadErrs = [];
for (const load of loaders) {
  try { lib = load(); break; } catch (e) { loadErrs.push(e.message); }
}
if (!lib) {
  window.showDiag('Could not load js/fetcher.js:\n- ' + loadErrs.join('\n- '));
  return;
}
const { extractTweetUrls, fetchTweetMedia, makeTempDir, downloadMedia, cleanup } = lib;


const $ = (s) => document.querySelector(s);
const store = {
  get(k, d = '') { try { return localStorage.getItem(k) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} },
};

function addRow(url) {
  const li = document.createElement('li');
  li.className = 'busy';
  const u = document.createElement('span'); u.className = 'u'; u.textContent = url;
  const m = document.createElement('span'); m.className = 'msg';
  li.append(u, m);
  $('#list').prepend(li);
  return li;
}
function setRow(li, state, msg) {
  li.className = state;
  li.querySelector('.msg').textContent = msg;
}

async function readClipboard() {
  try {
    if (typeof eagle !== 'undefined' && eagle.clipboard && eagle.clipboard.readText) {
      return (await eagle.clipboard.readText()) || '';
    }
  } catch (_) {}
  try { return await navigator.clipboard.readText(); } catch (_) { return ''; }
}

async function pasteFromClipboard() {
  const urls = extractTweetUrls(await readClipboard());
  if (urls.length) {
    const cur = $('#links').value.trim();
    $('#links').value = (cur ? cur + '\n' : '') + urls.join('\n');
  }
}

async function run() {
  const urls = extractTweetUrls($('#links').value);
  if (!urls.length) { addRow('—').querySelector('.msg').textContent = 'No valid tweet link found.'; return; }

  store.set('tags', $('#tags').value);
  store.set('ytdlp', $('#ytdlp').value);
  store.set('cookies', $('#cookies').value);

  const opts = {
    ytdlpPath: $('#ytdlp').value.trim() || 'yt-dlp',
    cookiesFrom: $('#cookies').value.trim() || undefined,
  };
  const baseTags = $('#tags').value.split(',').map((s) => s.trim()).filter(Boolean);

  let folders = [];
  try { folders = (await eagle.folder.getSelected()).map((f) => f.id); } catch (_) {}

  $('#go').disabled = true;
  const dir = makeTempDir();
  try {
    for (const url of urls) {
      const row = addRow(url);
      try {
        setRow(row, 'busy', 'Fetching tweet info…');
        const r = await fetchTweetMedia(url, opts);
        let done = 0;
        for (let i = 0; i < r.media.length; i++) {
          setRow(row, 'busy', `Source: ${r.source} — downloading ${i + 1}/${r.media.length}…`);
          const m = r.media[i];
          const file = await downloadMedia(m.url, `${r.author}_${r.id}_${i + 1}`, dir);
          const suffix = r.media.length > 1 ? ` (${i + 1})` : '';
          await eagle.item.addFromPath(file, {
            name: `${r.author} - ${r.id}${suffix}`,
            website: r.tweetUrl,
            annotation: r.text || '',
            tags: ['twitter', `@${r.author}`, ...baseTags],
            ...(folders.length ? { folders } : {}),
          });
          done++;
        }
        setRow(row, 'ok', `Added ${done} file(s) to Eagle (source: ${r.source}).`);
      } catch (e) {
        setRow(row, 'err', e.message);
      }
    }
  } finally {
    cleanup(dir);
    $('#go').disabled = false;
  }
}

$('#go').addEventListener('click', run);
$('#paste').addEventListener('click', pasteFromClipboard);
$('#tags').value = store.get('tags');
$('#ytdlp').value = store.get('ytdlp');
$('#cookies').value = store.get('cookies');

if (typeof eagle !== 'undefined' && eagle.onPluginCreate) {
  eagle.onPluginCreate(() => { pasteFromClipboard(); });
} else {
  pasteFromClipboard();
}

window.showDiag('Plugin ready (v1.0.1)', true);
})();
