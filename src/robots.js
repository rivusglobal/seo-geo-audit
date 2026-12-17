// robots.txt matching (RFC 9309): most specific user-agent group, then longest matching rule, Allow wins ties.
export function parseRobots(text) {
  const groups = [], sitemaps = [];
  let group = null, inRules = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z-]+)\s*:\s*([^#]*)/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === 'sitemap') sitemaps.push(value);
    else if (key === 'user-agent') {
      if (!group || inRules) { group = { agents: [], rules: [] }; groups.push(group); inRules = false; }
      group.agents.push(value.toLowerCase());
    } else if (group && (key === 'allow' || key === 'disallow')) {
      inRules = true;
      if (value) group.rules.push({ allow: key === 'allow', path: value });
    }
  }
  return { groups, sitemaps };
}

// "*" and "$" matching without a regex, so a hostile rule cannot backtrack exponentially.
function matches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    if (anchored && i === parts.length - 1) return path.length - parts[i].length >= at && path.endsWith(parts[i]);
    const found = path.indexOf(parts[i], at);
    if (found < 0) return false;
    at = found + parts[i].length;
  }
  return !anchored || at === path.length;
}

export function isAllowed(robots, bot, path) {
  const name = bot.toLowerCase();
  let group = robots.groups.filter((g) => g.agents.includes(name));
  if (!group.length) group = robots.groups.filter((g) => g.agents.includes('*'));
  let best = { allow: true, path: '' };
  for (const rule of group.flatMap((g) => g.rules)) {
    if (!matches(rule.path, path)) continue;
    if (rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
  }
  return best.allow;
}
