// 轻量 glob 匹配：支持 **、*、?，按相对路径匹配
function compileGlob(pattern) {
  let re = pattern.trim();
  re = re.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  re = re.replace(/\*\*/g, '::DOUBLE::');
  re = re.replace(/\*/g, '[^/]*');
  re = re.replace(/::DOUBLE::/g, '.*');
  re = re.replace(/\?/g, '[^/]');
  return new RegExp('^' + re + '$', 'i');
}

export function globMatch(relPath, patterns) {
  if (!patterns || patterns.length === 0) return false;
  for (const p of patterns) {
    if (compileGlob(p).test(relPath)) return true;
  }
  return false;
}

export function isExcluded(relPath, excludedPatterns, baseName) {
  // 点开头的隐藏文件/目录
  if (/(^|\/)\./.test(relPath)) return true;
  if (globMatch(relPath, excludedPatterns)) return true;
  if (baseName && globMatch(baseName, excludedPatterns)) return true;
  return false;
}
