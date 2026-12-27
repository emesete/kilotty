// The way out of the terminal: the links in the panel, and the ones that report a problem on GitHub with the card and the browser already
// written. Nothing is sent from here: they open a form, and whoever reports sees all of it before posting it.
const $ = (id) => document.getElementById(id);
const NUEVO = 'https://github.com/emesete/kilotty/issues/new';

let tarjeta = '';   // empty if the browser does not say: the form asks for it
navigator.gpu?.requestAdapter().then((a) => {
  const i = a?.info;
  if (i) tarjeta = [i.description || i.device, [i.vendor, i.architecture].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}).catch(() => {});

function navegador() {
  const u = navigator.userAgentData, b = u?.brands?.filter((x) => !/not.?a.?brand/i.test(x.brand)).map((x) => `${x.brand} ${x.version}`);
  return b?.length ? b.join(', ') : navigator.userAgent;
}

function direccion(plantilla) {
  const p = new URLSearchParams({ template: plantilla, gpu: [$('gpu').textContent, tarjeta].filter((x, k, l) => x && l.indexOf(x) === k).join(' · '), browser: navegador(),
    system: navigator.userAgentData?.platform || navigator.platform || '', sessions: new URLSearchParams(location.search).get('n') || $('cuantas').value });
  // what the page itself says about the GPU; never the commands or the files
  const m = $('dlggpu').open ? `${$('gput').textContent}\n${$('gpup').textContent}` : !$('aviso').hidden && /GPU/.test($('avisot').textContent) ? $('avisot').textContent : '';
  if (m) p.set('message', m.slice(0, 1500));
  return `${NUEVO}?${p}`;
}

for (const a of document.querySelectorAll('a[data-aviso]')) {
  const poner = () => { a.href = direccion(a.dataset.aviso); };
  for (const e of ['pointerdown', 'click', 'contextmenu']) a.addEventListener(e, poner);
}
