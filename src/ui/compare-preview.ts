import './compare-preview.css';
import { message } from './i18n';

export function renderComparePreview(root: HTMLElement): void {
  root.replaceChildren();

  const figure = document.createElement('figure');
  figure.className = 'compare-preview';

  const stage = document.createElement('div');
  stage.className = 'compare-stage';

  const original = document.createElement('img');
  original.className = 'compare-scene';
  original.src = 'preview/onepiece-soft.webp';
  original.alt = '';

  const enhanced = document.createElement('img');
  enhanced.className = 'compare-scene compare-enhanced';
  enhanced.src = 'preview/onepiece-sharp.webp';
  enhanced.alt = '';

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
  input.addEventListener('input', () => {
    stage.style.setProperty('--split', `${input.value}%`);
  });

  stage.append(original, enhanced, originalLabel, enhancedLabel, line, input);
  figure.append(stage);
  root.append(figure);
}
