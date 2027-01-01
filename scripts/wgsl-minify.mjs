const KERNEL_NAME_COMMENT = /\/\/ Name: [^\r\n]*/y;

export function minifyWGSL(source) {
  let withoutComments = '';
  let index = 0;
  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];
    if (current === '/' && next === '/') {
      KERNEL_NAME_COMMENT.lastIndex = index;
      const kernelName = KERNEL_NAME_COMMENT.exec(source)?.[0];
      if (kernelName) {
        withoutComments += kernelName;
        index += kernelName.length;
        continue;
      }
      index += 2;
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
      continue;
    }
    if (current === '/' && next === '*') {
      let depth = 1;
      index += 2;
      while (index < source.length && depth > 0) {
        if (source[index] === '/' && source[index + 1] === '*') {
          depth += 1;
          index += 2;
        } else if (source[index] === '*' && source[index + 1] === '/') {
          depth -= 1;
          index += 2;
        } else {
          if (source[index] === '\n' || source[index] === '\r') withoutComments += source[index];
          index += 1;
        }
      }
      continue;
    }
    withoutComments += current;
    index += 1;
  }
  const lines = withoutComments.split(/(\r\n|\n|\r)/);
  let output = '';
  let code = '';
  const flushCode = () => {
    if (!code) return;
    const collapsed = code.replace(/\s+/g, ' ').trim();
    if (collapsed) output += collapsed;
    code = '';
  };
  for (const part of lines) {
    if (part === '\r\n' || part === '\n' || part === '\r') {
      code += ' ';
      continue;
    }
    const trimmed = part.trim();
    if (trimmed.startsWith('// Name:')) {
      flushCode();
      if (output && !output.endsWith('\n')) output += '\n';
      output += `${trimmed}\n`;
      continue;
    }
    code += part;
  }
  flushCode();
  return output
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?([{}()[\];,]) ?/g, '$1')
    .replace(/\n +/g, '\n')
    .trim();
}
