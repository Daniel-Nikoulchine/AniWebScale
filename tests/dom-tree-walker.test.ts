// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { visitVideosDeep } from '../src/core/dom-tree-walker';

function videoNamed(id: string): HTMLVideoElement {
  const video = document.createElement('video');
  video.id = id;
  return video;
}

function visit(root: ParentNode): { videos: string[]; shadowRoots: ShadowRoot[] } {
  const videos: string[] = [];
  const shadowRoots: ShadowRoot[] = [];
  visitVideosDeep(root, {
    onVideo: video => videos.push(video.id),
    onShadowRoot: shadowRoot => shadowRoots.push(shadowRoot),
  });
  return { videos, shadowRoots };
}

describe('visitVideosDeep', () => {
  afterEach(() => document.body.replaceChildren());

  it('visits videos in light DOM and nested shadow roots once', () => {
    const host = document.createElement('div');
    const outer = host.attachShadow({ mode: 'open' });
    const innerHost = document.createElement('section');
    const inner = innerHost.attachShadow({ mode: 'open' });
    inner.append(videoNamed('inner'));
    outer.append(videoNamed('outer'), innerHost);
    host.append(videoNamed('light'));
    document.body.append(host);

    const found = visit(document);

    expect(found.videos.sort()).toEqual(['inner', 'light', 'outer']);
    expect(new Set(found.shadowRoots)).toEqual(new Set([outer, inner]));
    expect(found.shadowRoots).toHaveLength(2);
  });

  it('includes the root element itself', () => {
    expect(visit(videoNamed('root')).videos).toEqual(['root']);

    const host = document.createElement('div');
    const shadowRoot = host.attachShadow({ mode: 'open' });
    shadowRoot.append(videoNamed('shadow'));
    expect(visit(host)).toEqual({ videos: ['shadow'], shadowRoots: [shadowRoot] });
  });
});
