interface DeepVideoVisitor {
  onVideo: (video: HTMLVideoElement) => void;
  onShadowRoot?: (root: ShadowRoot) => void;
}

function visitNode(start: Node, visitor: DeepVideoVisitor): void {
  const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
  let node: Node | null = start;
  while (node) {
    if (node instanceof HTMLVideoElement) visitor.onVideo(node);
    if (typeof Element !== 'undefined' && node instanceof Element && node.shadowRoot) {
      visitNode(node.shadowRoot, visitor);
      visitor.onShadowRoot?.(node.shadowRoot);
    }
    node = walker.nextNode();
  }
}

export function visitVideosDeep(root: ParentNode, visitor: DeepVideoVisitor): void {
  visitNode(root, visitor);
}
