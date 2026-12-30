const SAFE_URL_RE = /^https?:\/\/[^\s]+$/i;

function appendInline(parent: HTMLElement, text: string): void {
	// Tokenize inline code, links, bold, italic, strikethrough safely without innerHTML.
	const pattern =
		/(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|(_([^_\n]+)_)/g;

	let lastIndex = 0;
	let match: RegExpExecArray | null = pattern.exec(text);

	while (match !== null) {
		if (match.index > lastIndex) {
			parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
		}

		if (match[1]) {
			const code = document.createElement('code');
			code.className = 'md-inline-code';
			code.textContent = match[1].slice(1, -1);
			parent.append(code);
		} else if (match[2]) {
			const label = match[3] ?? '';
			const href = match[4] ?? '';
			if (SAFE_URL_RE.test(href)) {
				const a = document.createElement('a');
				a.className = 'md-link';
				a.href = href;
				a.target = '_blank';
				a.rel = 'noopener noreferrer';
				a.textContent = label;
				parent.append(a);
			} else {
				parent.append(document.createTextNode(match[2]));
			}
		} else if (match[5]) {
			const strong = document.createElement('strong');
			strong.textContent = match[6] ?? '';
			parent.append(strong);
		} else if (match[7]) {
			const del = document.createElement('del');
			del.textContent = match[8] ?? '';
			parent.append(del);
		} else if (match[9] || match[11]) {
			const em = document.createElement('em');
			em.textContent = match[10] ?? match[12] ?? '';
			parent.append(em);
		}

		lastIndex = pattern.lastIndex;
		match = pattern.exec(text);
	}

	if (lastIndex < text.length) {
		parent.append(document.createTextNode(text.slice(lastIndex)));
	}
}

function splitTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
	return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed.includes('|')) {
		return false;
	}
	const cells = splitTableRow(trimmed);
	return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function createCodeBlock(
	lang: string,
	codeText: string,
	onCopyCode: (code: string) => void
): HTMLElement {
	const wrapper = document.createElement('div');
	wrapper.className = 'md-code-block';

	const header = document.createElement('div');
	header.className = 'md-code-header';

	const langEl = document.createElement('span');
	langEl.className = 'md-code-lang';
	langEl.textContent = lang || 'text';

	const copyBtn = document.createElement('button');
	copyBtn.type = 'button';
	copyBtn.className = 'md-copy-btn';
	copyBtn.textContent = 'Copy';
	copyBtn.addEventListener('click', () => {
		onCopyCode(codeText);
		copyBtn.textContent = 'Copied';
		setTimeout(() => {
			copyBtn.textContent = 'Copy';
		}, 1400);
	});

	header.append(langEl, copyBtn);

	const pre = document.createElement('pre');
	pre.className = 'md-pre';
	const code = document.createElement('code');
	code.textContent = codeText;
	pre.append(code);

	wrapper.append(header, pre);
	return wrapper;
}

/**
 * Renders Markdown to a CSP-safe DocumentFragment using DOM nodes and textContent only.
 */
export function renderMarkdown(
	text: string,
	onCopyCode: (code: string) => void
): DocumentFragment {
	const fragment = document.createDocumentFragment();
	if (!text) {
		return fragment;
	}

	const lines = text.replace(/\r\n/g, '\n').split('\n');
	let i = 0;

	while (i < lines.length) {
		const line = lines[i];

		// Blank line
		if (line.trim().length === 0) {
			i++;
			continue;
		}

		// Fenced code block
		const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(line);
		if (fenceMatch) {
			const fenceMarker = fenceMatch[1];
			const fenceChar = fenceMarker[0];
			const fenceLen = fenceMarker.length;
			const lang = fenceMatch[2] ?? '';
			const codeLines: string[] = [];
			i++;
			while (i < lines.length) {
				const closeLine = lines[i];
				if (
					closeLine.trim().startsWith(fenceChar.repeat(fenceLen)) &&
					closeLine.trim().replace(new RegExp(`\\${fenceChar}`, 'g'), '').length === 0
				) {
					i++;
					break;
				}
				codeLines.push(closeLine);
				i++;
			}
			fragment.append(createCodeBlock(lang, codeLines.join('\n'), onCopyCode));
			continue;
		}

		// Horizontal rule
		if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
			const hr = document.createElement('hr');
			hr.className = 'md-hr';
			fragment.append(hr);
			i++;
			continue;
		}

		// Heading
		const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
		if (headingMatch) {
			const level = Math.min(6, headingMatch[1].length);
			const heading = document.createElement(`h${level}`);
			heading.className = `md-heading md-h${level}`;
			appendInline(heading, headingMatch[2].trim());
			fragment.append(heading);
			i++;
			continue;
		}

		// Blockquote
		if (/^\s*>\s?/.test(line)) {
			const quoteLines: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
				quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
				i++;
			}
			const blockquote = document.createElement('blockquote');
			blockquote.className = 'md-blockquote';
			blockquote.append(renderMarkdown(quoteLines.join('\n'), onCopyCode));
			fragment.append(blockquote);
			continue;
		}

		// Pipe table
		if (
			line.includes('|') &&
			i + 1 < lines.length &&
			isTableSeparator(lines[i + 1])
		) {
			const headers = splitTableRow(line);
			i += 2;
			const rows: string[][] = [];
			while (i < lines.length && lines[i].includes('|') && lines[i].trim().length > 0) {
				rows.push(splitTableRow(lines[i]));
				i++;
			}

			const tableWrap = document.createElement('div');
			tableWrap.className = 'md-table-wrap';
			const table = document.createElement('table');
			table.className = 'md-table';

			const thead = document.createElement('thead');
			const headRow = document.createElement('tr');
			for (const cell of headers) {
				const th = document.createElement('th');
				appendInline(th, cell);
				headRow.append(th);
			}
			thead.append(headRow);
			table.append(thead);

			const tbody = document.createElement('tbody');
			for (const row of rows) {
				const tr = document.createElement('tr');
				for (let c = 0; c < headers.length; c++) {
					const td = document.createElement('td');
					appendInline(td, row[c] ?? '');
					tr.append(td);
				}
				tbody.append(tr);
			}
			table.append(tbody);
			tableWrap.append(table);
			fragment.append(tableWrap);
			continue;
		}

		// Unordered list
		if (/^\s*[-*+]\s+/.test(line)) {
			const ul = document.createElement('ul');
			ul.className = 'md-list';
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
				const li = document.createElement('li');
				appendInline(li, lines[i].replace(/^\s*[-*+]\s+/, ''));
				ul.append(li);
				i++;
			}
			fragment.append(ul);
			continue;
		}

		// Ordered list
		if (/^\s*\d+\.\s+/.test(line)) {
			const ol = document.createElement('ol');
			ol.className = 'md-list';
			while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
				const li = document.createElement('li');
				appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
				ol.append(li);
				i++;
			}
			fragment.append(ol);
			continue;
		}

		// Paragraph
		const paraLines: string[] = [];
		while (
			i < lines.length &&
			lines[i].trim().length > 0 &&
			!/^(`{3,}|~{3,})/.test(lines[i]) &&
			!/^#{1,6}\s+/.test(lines[i]) &&
			!/^\s*>\s?/.test(lines[i]) &&
			!/^\s*[-*+]\s+/.test(lines[i]) &&
			!/^\s*\d+\.\s+/.test(lines[i]) &&
			!/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
		) {
			paraLines.push(lines[i]);
			i++;
		}

		const p = document.createElement('p');
		p.className = 'md-p';
		paraLines.forEach((pLine, idx) => {
			if (idx > 0) {
				p.append(document.createElement('br'));
			}
			appendInline(p, pLine);
		});
		fragment.append(p);
	}

	return fragment;
}
