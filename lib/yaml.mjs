// A small YAML reader for databricks.yml and its includes: block maps and lists, quoted and plain scalars,
// flow lists and maps, block scalars (| and >), comments. No anchors, aliases or tags (they are kept as text).

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      if (i === 0 || /[\s:\[{,-]/.test(s[i - 1])) q = c;
    } else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

function unquote(s) {
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function scalar(s) {
  const t = s.trim();
  if (t === "" || t === "~" || /^null$/i.test(t)) return null;
  if (/^(true|false)$/i.test(t)) return t.toLowerCase() === "true";
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d*\.\d+$/.test(t)) return Number(t);
  if (t.startsWith("[") || t.startsWith("{")) return flow(t);
  return unquote(t);
}

function splitTop(s) {
  const parts = [];
  let depth = 0;
  let q = null;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === "[" || c === "{") {
      depth++;
      cur += c;
    } else if (c === "]" || c === "}") {
      depth--;
      cur += c;
    } else if (c === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function flow(t) {
  if (t.startsWith("[") && t.endsWith("]")) return splitTop(t.slice(1, -1)).map((x) => scalar(x));
  if (t.startsWith("{") && t.endsWith("}")) {
    const o = {};
    for (const p of splitTop(t.slice(1, -1))) {
      const m = p.match(/^\s*("[^"]*"|'[^']*'|[^:]+?)\s*:\s*(.*)$/s);
      if (m) o[unquote(m[1].trim())] = scalar(m[2]);
    }
    return o;
  }
  return t;
}

const KEY = /^("[^"]*"|'[^']*'|[^\s:#"'\[{][^:#]*?)\s*:(?:\s+(.*)|)$/;

export function parseYaml(text) {
  const lines = [];
  for (const raw of String(text).replace(/\t/g, "  ").split(/\r?\n/)) {
    if (/^\s*(---|\.\.\.)\s*$/.test(raw)) continue;
    const body = stripComment(raw).trimEnd();
    if (!body.trim()) {
      lines.push({ blank: true, raw });
      continue;
    }
    lines.push({ indent: body.length - body.trimStart().length, text: body.trim(), raw });
  }
  // Blank lines matter only inside block scalars: keep every raw line, and each real line's index into them.
  const rawAll = lines;
  lines.forEach((l, k) => (l.idx = k));
  const L = lines.filter((l) => !l.blank);
  let i = 0;

  const blockScalar = (indent, style) => {
    const start = L[i - 1].idx + 1;
    const out = [];
    let blockIndent = null;
    let k = start;
    for (; k < rawAll.length; k++) {
      const l = rawAll[k];
      if (l.blank) {
        out.push("");
        continue;
      }
      const ind = l.raw.length - l.raw.trimStart().length;
      if (ind <= indent) break;
      blockIndent ??= ind;
      out.push(l.raw.slice(Math.min(blockIndent, ind)).trimEnd());
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    // Skip the lines the block consumed.
    while (i < L.length && L[i].idx < k) i++;
    return style.startsWith(">") ? out.join(" ").replace(/\s+\n/g, "\n") : out.join("\n");
  };

  function parseBlock(indent) {
    const l = L[i];
    if (!l || l.indent < indent) return null;
    return l.text === "-" || l.text.startsWith("- ") ? parseSeq(l.indent) : parseMap(l.indent);
  }

  function parseSeq(indent) {
    const arr = [];
    while (i < L.length && L[i].indent === indent && (L[i].text === "-" || L[i].text.startsWith("- "))) {
      const l = L[i];
      const rest = l.text === "-" ? "" : l.text.slice(2).trimStart();
      if (!rest) {
        i++;
        arr.push(L[i] && L[i].indent > indent ? parseBlock(L[i].indent) : null);
      } else if ((rest === "-" || rest.startsWith("- ")) || (KEY.test(rest) && !/^["'].*["']$/.test(rest) && !rest.startsWith("[") && !rest.startsWith("{"))) {
        // A map (or nested list) that starts on the dash line: re-read the rest as a line indented to its column.
        const col = l.indent + (l.text.length - rest.length);
        L[i] = { indent: col, text: rest, raw: " ".repeat(col) + rest, idx: l.idx };
        arr.push(parseBlock(col));
      } else {
        i++;
        arr.push(scalar(rest));
      }
    }
    return arr;
  }

  function parseMap(indent) {
    const obj = {};
    while (i < L.length && L[i].indent === indent && !(L[i].text === "-" || L[i].text.startsWith("- "))) {
      const l = L[i];
      const m = l.text.match(KEY);
      if (!m) {
        i++;
        continue;
      }
      const key = unquote(m[1].trim());
      const rest = (m[2] ?? "").trim();
      i++;
      if (rest === "") {
        const n = L[i];
        if (n && n.indent > indent) obj[key] = parseBlock(n.indent);
        else if (n && n.indent === indent && (n.text === "-" || n.text.startsWith("- "))) obj[key] = parseSeq(indent);
        else obj[key] = null;
      } else if (/^[|>][+-]?\d*$/.test(rest)) obj[key] = blockScalar(indent, rest);
      else obj[key] = scalar(rest);
    }
    return obj;
  }

  if (!L.length) return null;
  return parseBlock(L[0].indent);
}
