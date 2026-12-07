export interface TemporaryInlineStyle {
  originalValue: string;
  originalPriority: string;
  appliedValue: string;
  appliedPriority: string;
}

export type TemporaryInlineStyles = Map<string, TemporaryInlineStyle>;

export function applyTemporaryStyles(
  element: HTMLElement,
  properties: Readonly<Record<string, string>>,
): TemporaryInlineStyles {
  const snapshots: TemporaryInlineStyles = new Map();
  for (const [name, value] of Object.entries(properties)) {
    const originalValue = element.style.getPropertyValue(name);
    const originalPriority = element.style.getPropertyPriority(name);
    element.style.setProperty(name, value, 'important');
    snapshots.set(name, {
      originalValue,
      originalPriority,
      appliedValue: element.style.getPropertyValue(name),
      appliedPriority: element.style.getPropertyPriority(name),
    });
  }
  return snapshots;
}

export function restoreTemporaryStyles(
  element: HTMLElement,
  snapshots: TemporaryInlineStyles,
): void {
  for (const [name, snapshot] of snapshots) {
    if (element.style.getPropertyValue(name) !== snapshot.appliedValue
        || element.style.getPropertyPriority(name) !== snapshot.appliedPriority) continue;
    if (!snapshot.originalValue && !snapshot.originalPriority) element.style.removeProperty(name);
    else element.style.setProperty(name, snapshot.originalValue, snapshot.originalPriority);
  }
}

export function applyTemporaryProperty(
  element: HTMLElement,
  name: string,
  value: string,
): TemporaryInlineStyles {
  return applyTemporaryStyles(element, { [name]: value });
}
