import './compare-preview.css';
import { message } from './i18n';

function creditLink(href: string, text: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = text;
  return link;
}

function localizedSpan(key: string, fallback: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.dataset.i18n = key;
  span.textContent = message(key, fallback);
  return span;
}

function renderFootageCredit(): HTMLElement {
  const caption = document.createElement('figcaption');
  caption.append(
    localizedSpan('previewFootage', 'Footage:'),
    ' ',
    creditLink('https://morevnaproject.org/demo', 'Marya Morevna Demo'),
    ', Morevna Project, ',
    creditLink('https://creativecommons.org/licenses/by/3.0/', 'CC BY 3.0'),
    ', ',
    localizedSpan('previewFootageChanges', 'cropped and scaled'),
  );
  return caption;
}

export function renderComparePreview(root: HTMLElement): void {
  root.replaceChildren();

  const figure = document.createElement('figure');
  figure.className = 'compare-preview';

  const stage = document.createElement('div');
  stage.className = 'compare-stage';

  const original = document.createElement('img');
  original.className = 'compare-scene';
  original.src = 'preview/scene-source.webp';
  original.alt = '';
  original.decoding = 'async';

  const enhanced = document.createElement('img');
  enhanced.className = 'compare-scene compare-enhanced';
  enhanced.src = 'preview/scene-upscaled.webp';
  enhanced.alt = '';
  enhanced.decoding = 'async';

  const originalLabel = document.createElement('span');
  originalLabel.className = 'compare-label compare-label-original';
  originalLabel.dataset.i18n = 'previewOriginal';
  originalLabel.textContent = message('previewOriginal', 'Original');

  const enhancedLabel = document.createElement('span');
  enhancedLabel.className = 'compare-label compare-label-enhanced';
  enhancedLabel.dataset.i18n = 'previewEnhanced';
  enhancedLabel.textContent = message('previewEnhanced', 'AniWebScale');

  const line = document.createElement('div');
  line.className = 'compare-line';
  line.setAttribute('aria-hidden', 'true');
  const handle = document.createElement('span');
  handle.className = 'compare-handle';
  const arrows = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  arrows.setAttribute('viewBox', '0 0 24 24');
  arrows.setAttribute('width', '18');
  arrows.setAttribute('height', '18');
  arrows.setAttribute('fill', 'none');
  arrows.setAttribute('stroke', 'currentColor');
  arrows.setAttribute('stroke-width', '2');
  arrows.setAttribute('stroke-linecap', 'round');
  arrows.setAttribute('stroke-linejoin', 'round');
  arrows.setAttribute('aria-hidden', 'true');
  const leftArrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  leftArrow.setAttribute('d', 'M8 7l-5 5 5 5');
  const rightArrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  rightArrow.setAttribute('d', 'M16 7l5 5-5 5');
  arrows.append(leftArrow, rightArrow);
  handle.append(arrows);
  line.append(handle);

  const input = document.createElement('input');
  input.type = 'range';
  input.min = '8';
  input.max = '92';
  input.value = '50';
  input.setAttribute('aria-label', message('previewCompareLabel', 'Compare original and enhanced frame'));
  input.dataset.i18nAriaLabel = 'previewCompareLabel';
  let updateFrame: number | null = null;
  const applySplit = (): void => {
    updateFrame = null;
    stage.style.setProperty('--split', `${input.value}%`);
  };
  input.addEventListener('input', () => {
    if (updateFrame !== null) return;
    updateFrame = window.requestAnimationFrame(applySplit);
  });

  stage.append(original, enhanced, originalLabel, enhancedLabel, line, input);
  figure.append(stage, renderFootageCredit());
  root.append(figure);
}
