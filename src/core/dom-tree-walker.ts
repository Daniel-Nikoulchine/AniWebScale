interface DeepVideoVisitor {
  onVideo: (video: HTMLVideoElement) => void;
  onShadowRoot?: (root: ShadowRoot) => void;
}

function openShadowRoots(root: Node): ShadowRoot[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  const shadowRoots: ShadowRoot[] = [];
  for (let node: Node | null = root; node; node = walker.nextNode()) {
    const { shadowRoot } = node as Element;
    if (shadowRoot) shadowRoots.push(shadowRoot);
  }
  return shadowRoots;
}

export function visitVideosDeep(root: ParentNode, visitor: DeepVideoVisitor): void {
  if (root instanceof HTMLVideoElement) visitor.onVideo(root);
  root.querySelectorAll('video').forEach(visitor.onVideo);
  for (const shadowRoot of openShadowRoots(root)) {
    visitVideosDeep(shadowRoot, visitor);
    visitor.onShadowRoot?.(shadowRoot);
  }
}
