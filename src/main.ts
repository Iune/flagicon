import type { WorkerRequest, WorkerResponse } from './worker';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const input = $<HTMLInputElement>('file-input');
const dropzone = $<HTMLButtonElement>('dropzone');
const errorBox = $<HTMLParagraphElement>('error');
const source = $<HTMLElement>('source');
const sourceThumb = $<HTMLImageElement>('source-thumb');
const sourceName = $<HTMLParagraphElement>('source-name');
const sourceDims = $<HTMLParagraphElement>('source-dims');
const clearButton = $<HTMLButtonElement>('clear');
const results = $<HTMLElement>('results');
const template = $<HTMLTemplateElement>('result-template');

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
let requestId = 0;
let urls: string[] = [];

const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', '']);

function revokeUrls() {
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
}

function objectUrl(blob: Blob): string {
  const u = URL.createObjectURL(blob);
  urls.push(u);
  return u;
}

function showError(message: string) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function reset() {
  requestId++;
  revokeUrls();
  errorBox.hidden = true;
  errorBox.textContent = '';
  source.hidden = true;
  results.hidden = true;
  results.replaceChildren();
  sourceThumb.removeAttribute('src');
}

/** "My Flag.v2.png" -> "My Flag.v2" */
export function fileStem(name: string): string {
  const i = name.lastIndexOf('.');
  const stem = i > 0 ? name.slice(0, i) : name;
  return stem || 'flag';
}

async function handleFile(file: File) {
  reset();
  const id = requestId;
  if (!ACCEPTED_TYPES.has(file.type)) {
    showError(`“${file.name}” isn’t a PNG or JPEG image. Choose a .png or .jpg file.`);
    return;
  }
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    showError(`“${file.name}” couldn’t be read. Try choosing it again.`);
    return;
  }
  if (id !== requestId) return;
  const req: WorkerRequest = { id, bytes };
  worker.postMessage(req, [bytes]);
  pending.set(id, file);
}

const pending = new Map<number, File>();

worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
  const res = e.data;
  const file = pending.get(res.id);
  pending.delete(res.id);
  if (!file || res.id !== requestId) return;
  if (!res.ok) {
    showError(
      res.formatError
        ? `“${file.name}” couldn’t be read as a PNG or JPEG image (${res.message}).`
        : `Something went wrong while processing “${file.name}”: ${res.message}`,
    );
    return;
  }
  sourceThumb.src = objectUrl(file);
  sourceName.textContent = file.name;
  sourceName.title = file.name;
  sourceDims.textContent = `${res.width} × ${res.height} px`;
  source.hidden = false;

  const stem = fileStem(file.name);
  const square = res.width === res.height;
  const cards = square
    ? [card('Icon', res.center, `${stem}-center.png`)]
    : [card('Center aligned', res.center, `${stem}-center.png`), card('Left aligned', res.left, `${stem}-left.png`)];
  results.classList.toggle('single', square);
  results.replaceChildren(...cards);
  results.hidden = false;
};

worker.onerror = () => {
  pending.clear();
  showError('The image processor failed to start. Reload the page and try again.');
};

function card(title: string, png: Uint8Array, filename: string): HTMLElement {
  const node = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const url = objectUrl(new Blob([png as BlobPart], { type: 'image/png' }));
  const large = node.querySelector<HTMLImageElement>('.result-large')!;
  const actual = node.querySelector<HTMLImageElement>('.result-actual')!;
  large.src = url;
  large.alt = `${title} icon, enlarged`;
  actual.src = url;
  actual.alt = `${title} icon, actual size`;
  node.querySelector('.result-title')!.textContent = title;
  const link = node.querySelector<HTMLAnchorElement>('.download')!;
  link.href = url;
  link.download = filename;
  link.setAttribute('aria-label', `Download ${title.toLowerCase()} icon as ${filename}`);
  link.title = `Download ${filename}`;
  return node;
}

// ---- input wiring ----
dropzone.addEventListener('click', () => input.click());

input.addEventListener('change', () => {
  const file = input.files?.[0];
  input.value = ''; // allow re-selecting the same file
  if (file) void handleFile(file);
});

clearButton.addEventListener('click', () => {
  reset();
  dropzone.focus();
});

let dragDepth = 0;
const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');

window.addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault(); // stop the browser from opening dropped files
});
window.addEventListener('drop', (e) => {
  if (hasFiles(e)) e.preventDefault();
});

dropzone.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  dropzone.classList.add('is-dragover');
});
dropzone.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
});
dropzone.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropzone.classList.remove('is-dragover');
});
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropzone.classList.remove('is-dragover');
  const files = e.dataTransfer?.files;
  if (!files || files.length === 0) return;
  if (files.length > 1) {
    reset();
    showError('Drop one image at a time.');
    return;
  }
  void handleFile(files[0]);
});
