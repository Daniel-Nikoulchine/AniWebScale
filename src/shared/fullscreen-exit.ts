export interface FullscreenExitFrameResponse {
  ok?: boolean;
  fullscreenActive?: boolean;
}

export type FullscreenExitState = 'exited' | 'active' | 'unknown';

export function resolveFullscreenExitState(
  topFrame: FullscreenExitFrameResponse | null,
  sourceFrame: FullscreenExitFrameResponse | null,
): FullscreenExitState {
  const authoritative = topFrame?.ok === true && typeof topFrame.fullscreenActive === 'boolean'
    ? topFrame
    : sourceFrame?.ok === true && typeof sourceFrame.fullscreenActive === 'boolean'
      ? sourceFrame
      : null;
  if (!authoritative) return 'unknown';
  return authoritative.fullscreenActive ? 'active' : 'exited';
}
