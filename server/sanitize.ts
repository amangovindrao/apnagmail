import sanitizeHtml from 'sanitize-html';

/** Sanitizes incoming email HTML for safe display in the browser. */
export function sanitizeEmailHtml(html: string): string {
  if (!html) return '';
  return sanitizeHtml(html, {
    allowedTags: [
      'a', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'small', 'big', 'mark',
      'p', 'div', 'span', 'br', 'hr', 'blockquote', 'pre', 'code', 'font', 'center',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
      'img', 'figure', 'figcaption', 'section', 'article', 'header', 'footer', 'address', 'time',
    ],
    allowedAttributes: {
      a: ['href', 'name', 'title', 'target', 'rel', 'style'],
      img: ['src', 'alt', 'title', 'width', 'height', 'style', 'border'],
      table: ['width', 'height', 'cellpadding', 'cellspacing', 'border', 'align', 'style', 'bgcolor', 'role'],
      td: ['width', 'height', 'colspan', 'rowspan', 'align', 'valign', 'style', 'bgcolor', 'dir'],
      th: ['width', 'height', 'colspan', 'rowspan', 'align', 'valign', 'style', 'bgcolor', 'dir'],
      tr: ['style', 'align', 'valign', 'bgcolor'],
      tbody: ['style', 'align'],
      col: ['width', 'span', 'style'],
      font: ['color', 'face', 'size', 'style'],
      p: ['style', 'align', 'dir'],
      div: ['style', 'align', 'dir'],
      span: ['style', 'dir'],
      hr: ['style', 'width', 'size'],
      '*': ['style', 'dir', 'lang', 'title'],
    },
    allowedStyles: {
      '*': {
        color: [/^#[0-9a-fA-F]{3,8}$/, /^rgba?\([\d.,\s%]+\)$/, /^[a-zA-Z]+$/],
        'background-color': [/^#[0-9a-fA-F]{3,8}$/, /^rgba?\([\d.,\s%]+\)$/, /^[a-zA-Z]+$/],
        'font-size': [/^\d+(\.\d+)?(px|pt|em|rem|%)$/],
        'font-weight': [/^\d+$/, /^(bold|normal|bolder|lighter)$/],
        'font-style': [/^(italic|normal|oblique)$/],
        'font-family': [/^[\w\s,'"\-]+$/],
        'text-decoration': [/^[\w\s\-]+$/],
        'text-align': [/^(left|right|center|justify)$/],
        'line-height': [/^\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'letter-spacing': [/^-?\d+(\.\d+)?(px|em|rem)$/],
        margin: [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?(\s+-?\d+(\.\d+)?(px|pt|em|rem|%)?){0,3}$/],
        'margin-top': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'margin-bottom': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'margin-left': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'margin-right': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        padding: [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?(\s+-?\d+(\.\d+)?(px|pt|em|rem|%)?){0,3}$/],
        'padding-left': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'padding-right': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'padding-top': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'padding-bottom': [/^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        'border-collapse': [/^(collapse|separate)$/],
        border: [/^[\w\s#(),.%\-]+$/],
        'border-top': [/^[\w\s#(),.%\-]+$/],
        'border-bottom': [/^[\w\s#(),.%\-]+$/],
        'border-left': [/^[\w\s#(),.%\-]+$/],
        'border-right': [/^[\w\s#(),.%\-]+$/],
        'border-radius': [/^[\w\s#(),.%\-]+$/],
        width: [/^\d+(\.\d+)?(px|pt|em|rem|%)?$/, /^auto$/],
        height: [/^\d+(\.\d+)?(px|pt|em|rem|%)?$/, /^auto$/],
        'max-width': [/^\d+(\.\d+)?(px|pt|em|rem|%)?$/],
        display: [/^(block|inline|inline-block|none|table|table-cell|table-row|flex)$/],
        'vertical-align': [/^(top|middle|bottom|baseline)$/],
        'white-space': [/^(normal|nowrap|pre|pre-wrap|pre-line)$/],
        'word-break': [/^(normal|break-all|break-word)$/],
        'background-image': [/^none$/],
      },
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel', 'cid', 'data'],
    allowedSchemesByTag: { img: ['http', 'https', 'cid', 'data'], a: ['http', 'https', 'mailto', 'tel'] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, target: '_blank', rel: 'noopener noreferrer nofollow' },
      }),
    },
  });
}

export function sanitizeComposeHtml(html: string): string {
  // Slightly richer rules for content created in our own editor.
  return sanitizeEmailHtml(html);
}

export function htmlToText(html: string): string {
  if (!html) return '';
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function makeSnippet(text: string, max = 180): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export function escapeHtml(s: string): string {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
