const SAFE_LINK = /^https?:\/\//i;

export function sanitizeExtra(html: string): string {
  if (!html) return "";
  try {
    const template = document.createElement("template");
    template.innerHTML = html;
    const container = document.createElement("div");
    for (const node of [...template.content.childNodes]) {
      const safe = sanitizeNode(node);
      if (safe) container.append(safe);
    }
    return container.innerHTML;
  } catch {
    return escapeHtml(html);
  }
}

function sanitizeNode(node: Node): Node | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return document.createTextNode(node.textContent ?? "");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  if (element.tagName === "SCRIPT" || element.tagName === "STYLE") return null;
  if (element.tagName === "BR") return document.createElement("br");
  if (element.tagName === "A") return sanitizeLink(element);
  const fragment = document.createDocumentFragment();
  for (const child of [...element.childNodes]) {
    const safe = sanitizeNode(child);
    if (safe) fragment.append(safe);
  }
  return fragment;
}

function sanitizeLink(element: Element): Node {
  const href = element.getAttribute("href") ?? "";
  const label = element.textContent ?? "";
  if (!SAFE_LINK.test(href)) return document.createTextNode(label);
  const link = document.createElement("a");
  link.setAttribute("href", href);
  link.setAttribute("rel", "noreferrer noopener");
  link.setAttribute("target", "_blank");
  link.textContent = label || href;
  return link;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
