import type {
	ElicitationFieldOption,
	ElicitationFormField,
} from '../vibe/wireTypes';

export interface ParsedOmpForm {
	readonly message: string;
	readonly fields: ElicitationFormField[];
	readonly checkboxGroupNames: ReadonlySet<string>;
	readonly singleCheckboxNames: ReadonlySet<string>;
	readonly booldeckCardNames: ReadonlySet<string>;
}

interface HtmlElement {
	readonly kind: 'element';
	readonly tag: string;
	readonly attributes: Map<string, string>;
	readonly children: HtmlNode[];
	readonly parent: HtmlElement | null;
}

interface HtmlText {
	readonly kind: 'text';
	readonly text: string;
	readonly parent: HtmlElement | null;
}

type HtmlNode = HtmlElement | HtmlText;

interface ControlContext {
	readonly groupTitle: string | undefined;
	readonly paragraphTitle: string | undefined;
	readonly label: string | undefined;
}

const DEFAULT_MESSAGE = 'Please answer the following:';
const VOID_TAGS: Readonly<Record<string, true>> = {
	area: true,
	base: true,
	br: true,
	col: true,
	embed: true,
	hr: true,
	img: true,
	input: true,
	link: true,
	meta: true,
	param: true,
	source: true,
	track: true,
	wbr: true,
};
const RAW_TEXT_TAGS: Readonly<Record<string, true>> = {
	script: true,
	style: true,
	textarea: true,
};
const BLOCK_TAGS: Readonly<Record<string, true>> = {
	address: true,
	article: true,
	aside: true,
	blockquote: true,
	booldeck: true,
	br: true,
	card: true,
	dd: true,
	div: true,
	dl: true,
	dt: true,
	fieldset: true,
	figcaption: true,
	figure: true,
	footer: true,
	form: true,
	h1: true,
	h2: true,
	h3: true,
	h4: true,
	h5: true,
	h6: true,
	header: true,
	hr: true,
	legend: true,
	li: true,
	main: true,
	nav: true,
	ol: true,
	p: true,
	section: true,
	table: true,
	td: true,
	th: true,
	tr: true,
	ul: true,
};
const HEADING_TAGS: Readonly<Record<string, true>> = {
	h1: true,
	h2: true,
	h3: true,
	h4: true,
	h5: true,
	h6: true,
};
const CONTROL_TAGS: Readonly<Record<string, true>> = {
	card: true,
	input: true,
	select: true,
	textarea: true,
};
const SUPPORTED_INPUT_TYPES: Readonly<Record<string, true>> = {
	date: true,
	email: true,
	number: true,
	text: true,
	url: true,
};
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: '&',
	apos: "'",
	gt: '>',
	lt: '<',
	nbsp: ' ',
	quot: '"',
};

/**
 * Parses the small HTML form dialect emitted by omp into elicitation fields.
 */
export function parseOmpFormHtml(html: string): ParsedOmpForm {
	const root = parseHtml(html);
	const controls = collectControls(root);
	const fields: ElicitationFormField[] = [];
	const fieldNames = new Set<string>();
	const checkboxGroupNames = new Set<string>();
	const singleCheckboxNames = new Set<string>();
	const booldeckCardNames = new Set<string>();
	const radioGroups = groupControls(controls, 'radio');
	const checkboxGroups = groupControls(controls, 'checkbox');

	const addField = (field: ElicitationFormField): boolean => {
		if (fieldNames.has(field.name)) {
			return false;
		}
		fieldNames.add(field.name);
		fields.push(field);
		return true;
	};

	for (const control of controls) {
		const name = getAttribute(control, 'name')?.trim() ?? '';
		if (!name || fieldNames.has(name)) {
			continue;
		}

		if (control.tag === 'card') {
			const field: ElicitationFormField = {
				name,
				title: textContent(control) || name,
				fieldType: 'boolean',
				defaultValue: false,
			};
			setRequired(field, control);
			if (addField(field)) {
				booldeckCardNames.add(name);
			}
			continue;
		}

		if (control.tag === 'input') {
			const type = getAttribute(control, 'type')?.trim().toLowerCase() || 'text';
			if (type === 'radio') {
				addField(createRadioField(name, radioGroups.get(name) ?? [control]));
				continue;
			}
			if (type === 'checkbox') {
				const group = checkboxGroups.get(name) ?? [control];
				if (group.length > 1) {
					if (addField(createCheckboxGroupField(name, group))) {
						checkboxGroupNames.add(name);
					}
				} else if (addField(createSingleCheckboxField(name, control))) {
					singleCheckboxNames.add(name);
				}
				continue;
			}
			addInputField(control, name, type, addField);
			continue;
		}

		if (control.tag === 'select') {
			if (addField(createSelectField(control, name))) {
				if (hasAttribute(control, 'multiple')) {
					checkboxGroupNames.add(name);
				}
			}
			continue;
		}

		if (control.tag === 'textarea') {
			addField(createTextareaField(control, name));
		}
	}

	return {
		message: extractLeadingMessage(root),
		fields,
		checkboxGroupNames,
		singleCheckboxNames,
		booldeckCardNames,
	};
}

/**
 * Converts form-shaped JSON values to the types expected by elicitation fields.
 */
export function coerceOmpFormSubmission(
	parsed: ParsedOmpForm,
	rawContent: Record<string, unknown>
): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	const fieldsByName = new Map<string, ElicitationFormField>();
	for (const field of parsed.fields) {
		fieldsByName.set(field.name, field);
	}

	for (const [name, value] of Object.entries(rawContent)) {
		if (parsed.booldeckCardNames.has(name)) {
			result[name] = Boolean(value);
			continue;
		}
		if (parsed.singleCheckboxNames.has(name)) {
			if (value || typeof value === 'boolean') {
				result[name] = Boolean(value);
			}
			continue;
		}
		if (parsed.checkboxGroupNames.has(name)) {
			const values = Array.isArray(value) ? value : [value];
			result[name] = values
				.filter((entry) => entry !== null && entry !== undefined && entry !== '')
				.map((entry) => String(entry));
			continue;
		}

		const field = fieldsByName.get(name);
		if (
			(field?.fieldType === 'number' || field?.fieldType === 'integer') &&
			typeof value === 'string' &&
			value.trim().length > 0
		) {
			const numericValue = Number(value);
			if (Number.isFinite(numericValue)) {
				result[name] = numericValue;
				continue;
			}
		}

		if (isNonEmptyValue(value)) {
			result[name] = value;
		}
	}

	return result;
}

function addInputField(
	control: HtmlElement,
	name: string,
	type: string,
	addField: (field: ElicitationFormField) => boolean
): void {
	if (SUPPORTED_INPUT_TYPES[type] !== true) {
		return;
	}

	const context = getControlContext(control);
	const title = context.label || context.groupTitle || context.paragraphTitle || name;
	if (type === 'number') {
		const field: ElicitationFormField = { name, title, fieldType: 'number' };
		setRequired(field, control);
		setNumberAttribute(field, control, 'min', 'minimum');
		setNumberAttribute(field, control, 'max', 'maximum');
		const value = getAttribute(control, 'value');
		if (value !== undefined && value.trim().length > 0) {
			const defaultValue = Number(value);
			if (Number.isFinite(defaultValue)) {
				field.defaultValue = defaultValue;
			}
		}
		setPlaceholder(field, control);
		addField(field);
		return;
	}

	const field: ElicitationFormField = { name, title, fieldType: 'string' };
	setRequired(field, control);
	if (type === 'email') {
		field.format = 'email';
	} else if (type === 'url') {
		field.format = 'uri';
	} else if (type === 'date') {
		field.format = 'date';
	}
	const value = getAttribute(control, 'value');
	if (value !== undefined) {
		field.defaultValue = value;
	}
	setPlaceholder(field, control);
	addField(field);
}

function createRadioField(name: string, group: readonly HtmlElement[]): ElicitationFormField {
	const first = group[0];
	const context = getControlContext(first);
	const options = group.map((control) => createInputOption(control));
	const checked = group.find((control) => hasAttribute(control, 'checked'));
	const field: ElicitationFormField = {
		name,
		title: context.groupTitle || context.paragraphTitle || name,
		fieldType: 'enum',
		options,
		defaultValue: checked ? inputValue(checked) : options[0]?.value,
	};
	if (group.some((control) => hasAttribute(control, 'required'))) {
		field.required = true;
	}
	return field;
}

function createCheckboxGroupField(
	name: string,
	group: readonly HtmlElement[]
): ElicitationFormField {
	const context = getControlContext(group[0]);
	const field: ElicitationFormField = {
		name,
		title: context.groupTitle || context.paragraphTitle || name,
		fieldType: 'multi_enum',
		options: group.map((control) => createInputOption(control)),
		defaultValue: group
			.filter((control) => hasAttribute(control, 'checked'))
			.map((control) => inputValue(control)),
	};
	if (group.some((control) => hasAttribute(control, 'required'))) {
		field.required = true;
	}
	return field;
}

function createSingleCheckboxField(name: string, control: HtmlElement): ElicitationFormField {
	const context = getControlContext(control);
	const field: ElicitationFormField = {
		name,
		title: context.label || context.groupTitle || context.paragraphTitle || name,
		fieldType: 'boolean',
		defaultValue: hasAttribute(control, 'checked'),
	};
	setRequired(field, control);
	setPlaceholder(field, control);
	return field;
}

function createSelectField(control: HtmlElement, name: string): ElicitationFormField {
	const context = getControlContext(control);
	const optionElements = collectDescendants(control, 'option');
	const options = optionElements.map((option): ElicitationFieldOption => {
		const text = textContent(option);
		const value = getAttribute(option, 'value') ?? text;
		return {
			value,
			label: text || getAttribute(option, 'label') || value,
		};
	});
	const multiple = hasAttribute(control, 'multiple');
	const selectedValues = optionElements.flatMap((option, index) =>
		hasAttribute(option, 'selected') ? [options[index]?.value ?? ''] : []
	);
	const field: ElicitationFormField = {
		name,
		title: context.label || context.groupTitle || context.paragraphTitle || name,
		fieldType: multiple ? 'multi_enum' : 'enum',
		options,
	};
	setRequired(field, control);
	setPlaceholder(field, control);
	if (multiple) {
		field.defaultValue = selectedValues;
	} else if (options.length > 0) {
		field.defaultValue = selectedValues[0] ?? options[0]?.value;
	}
	return field;
}

function createTextareaField(control: HtmlElement, name: string): ElicitationFormField {
	const context = getControlContext(control);
	const field: ElicitationFormField = {
		name,
		title: context.label || context.groupTitle || context.paragraphTitle || name,
		fieldType: 'string',
		defaultValue: textContent(control),
	};
	setRequired(field, control);
	setPlaceholder(field, control);
	return field;
}

function createInputOption(control: HtmlElement): ElicitationFieldOption {
	const value = inputValue(control);
	return {
		value,
		label: getControlContext(control).label || value,
	};
}

function inputValue(control: HtmlElement): string {
	return getAttribute(control, 'value') ?? 'on';
}

function setRequired(field: ElicitationFormField, control: HtmlElement): void {
	if (hasAttribute(control, 'required')) {
		field.required = true;
	}
}

function setPlaceholder(field: ElicitationFormField, control: HtmlElement): void {
	const placeholder = getAttribute(control, 'placeholder')?.trim();
	if (placeholder) {
		field.description = placeholder;
	}
}

function setNumberAttribute(
	field: ElicitationFormField,
	control: HtmlElement,
	attributeName: 'min' | 'max',
	fieldName: 'minimum' | 'maximum'
): void {
	const rawValue = getAttribute(control, attributeName);
	if (rawValue === undefined || rawValue.trim().length === 0) {
		return;
	}
	const value = Number(rawValue);
	if (Number.isFinite(value)) {
		field[fieldName] = value;
	}
}

function isNonEmptyValue(value: unknown): boolean {
	if (value === null || value === undefined) {
		return false;
	}
	if (typeof value === 'string') {
		return value.trim().length > 0;
	}
	if (Array.isArray(value)) {
		return value.length > 0;
	}
	return true;
}

function groupControls(
	controls: readonly HtmlElement[],
	type: 'radio' | 'checkbox'
): Map<string, HtmlElement[]> {
	const groups = new Map<string, HtmlElement[]>();
	for (const control of controls) {
		if (
			control.tag !== 'input' ||
			(getAttribute(control, 'type')?.trim().toLowerCase() || 'text') !== type
		) {
			continue;
		}
		const name = getAttribute(control, 'name')?.trim() ?? '';
		if (!name) {
			continue;
		}
		const group = groups.get(name);
		if (group) {
			group.push(control);
		} else {
			groups.set(name, [control]);
		}
	}
	return groups;
}

function getControlContext(control: HtmlElement): ControlContext {
	return {
		groupTitle: findGroupTitle(control),
		paragraphTitle: findPrecedingParagraph(control),
		label: findEnclosingLabel(control),
	};
}

function findGroupTitle(control: HtmlElement): string | undefined {
	let ancestor = control.parent;
	while (ancestor) {
		if (ancestor.tag === 'fieldset') {
			const legend = ancestor.children.find(
				(child): child is HtmlElement => child.kind === 'element' && child.tag === 'legend'
			);
			const title = legend ? textContent(legend) : '';
			if (title) {
				return title;
			}
		}
		ancestor = ancestor.parent;
	}
	return undefined;
}

function findEnclosingLabel(control: HtmlElement): string | undefined {
	let ancestor = control.parent;
	while (ancestor) {
		if (ancestor.tag === 'label') {
			return textContent(ancestor) || undefined;
		}
		ancestor = ancestor.parent;
	}
	return undefined;
}

function findPrecedingParagraph(control: HtmlElement): string | undefined {
	let current: HtmlElement = control;
	while (current.parent) {
		const parent: HtmlElement = current.parent;
		const previous = previousElementSibling(current);
		if (previous) {
			return previous.tag === 'p' ? textContent(previous) || undefined : undefined;
		}
		current = parent;
	}
	return undefined;
}

function previousElementSibling(element: HtmlElement): HtmlElement | undefined {
	const parent = element.parent;
	if (!parent) {
		return undefined;
	}
	const index = parent.children.indexOf(element);
	for (let childIndex = index - 1; childIndex >= 0; childIndex -= 1) {
		const child = parent.children[childIndex];
		if (child?.kind === 'element') {
			return child;
		}
	}
	return undefined;
}

function collectControls(root: HtmlElement): HtmlElement[] {
	const controls: HtmlElement[] = [];
	const visit = (element: HtmlElement): void => {
		for (const child of element.children) {
			if (child.kind !== 'element') {
				continue;
			}
			if (CONTROL_TAGS[child.tag] === true) {
				controls.push(child);
				continue;
			}
			visit(child);
		}
	};
	visit(root);
	return controls;
}

function collectDescendants(element: HtmlElement, tag: string): HtmlElement[] {
	const matches: HtmlElement[] = [];
	const visit = (current: HtmlElement): void => {
		for (const child of current.children) {
			if (child.kind !== 'element') {
				continue;
			}
			if (child.tag === tag) {
				matches.push(child);
			}
			visit(child);
		}
	};
	visit(element);
	return matches;
}

function extractLeadingMessage(root: HtmlElement): string {
	const parts: string[] = [];
	let reachedControl = false;
	const visit = (element: HtmlElement, suppress: boolean): void => {
		if (reachedControl) {
			return;
		}
		for (const child of element.children) {
			if (child.kind !== 'element') {
				continue;
			}
			if (CONTROL_TAGS[child.tag] === true) {
				reachedControl = true;
				return;
			}
			const childSuppress =
				suppress || child.tag === 'booldeck' || child.tag === 'label' || child.tag === 'button';
			if (!childSuppress && (child.tag === 'p' || HEADING_TAGS[child.tag] === true)) {
				const text = textContent(child);
				if (text) {
					parts.push(text);
				}
				continue;
			}
			visit(child, childSuppress);
			if (reachedControl) {
				return;
			}
		}
	};
	visit(root, false);
	return parts.join('\n').trim() || DEFAULT_MESSAGE;
}

function parseHtml(html: string): HtmlElement {
	const root: HtmlElement = {
		kind: 'element',
		tag: '#root',
		attributes: new Map<string, string>(),
		children: [],
		parent: null,
	};
	let current = root;
	let index = 0;
	const lowerHtml = html.toLowerCase();

	while (index < html.length) {
		if (RAW_TEXT_TAGS[current.tag] === true) {
			const closeIndex = lowerHtml.indexOf(`</${current.tag}`, index);
			const textEnd = closeIndex === -1 ? html.length : closeIndex;
			if (textEnd > index) {
				appendText(current, html.slice(index, textEnd));
			}
			index = textEnd;
			if (closeIndex === -1) {
				continue;
			}
		}

		if (html[index] !== '<') {
			const nextTag = html.indexOf('<', index);
			const textEnd = nextTag === -1 ? html.length : nextTag;
			appendText(current, html.slice(index, textEnd));
			index = textEnd;
			continue;
		}

		if (html.startsWith('<!--', index)) {
			const commentEnd = html.indexOf('-->', index + 4);
			index = commentEnd === -1 ? html.length : commentEnd + 3;
			continue;
		}

		const tagEnd = findTagEnd(html, index);
		if (tagEnd === -1) {
			appendText(current, html.slice(index));
			break;
		}
		const rawTag = html.slice(index, tagEnd + 1);
		if (/^<\s*[!?]/.test(rawTag)) {
			index = tagEnd + 1;
			continue;
		}

		const closingMatch = /^<\s*\/\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(rawTag);
		if (closingMatch) {
			const tag = closingMatch[1]?.toLowerCase() ?? '';
			let matching: HtmlElement | null = current;
			while (matching && matching.parent && matching.tag !== tag) {
				matching = matching.parent;
			}
			if (matching?.parent && matching.tag === tag) {
				current = matching.parent;
			}
			index = tagEnd + 1;
			continue;
		}

		const openingMatch = /^<\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(rawTag);
		if (!openingMatch) {
			appendText(current, '<');
			index += 1;
			continue;
		}

		const tag = openingMatch[1]?.toLowerCase() ?? '';
		const element: HtmlElement = {
			kind: 'element',
			tag,
			attributes: new Map<string, string>(),
			children: [],
			parent: current,
		};
		const inner = html.slice(index + 1, tagEnd);
		const selfClosing = /\/\s*$/.test(inner);
		const attributeText = inner
			.slice(openingMatch[0].length - 1)
			.replace(/\/\s*$/, '');
		parseAttributes(element.attributes, attributeText);
		current.children.push(element);
		index = tagEnd + 1;
		if (!selfClosing && VOID_TAGS[tag] !== true) {
			current = element;
		}
	}

	return root;
}

function appendText(parent: HtmlElement, text: string): void {
	if (text) {
		parent.children.push({ kind: 'text', text, parent });
	}
}

function findTagEnd(html: string, start: number): number {
	let quote = '';
	for (let index = start + 1; index < html.length; index += 1) {
		const character = html[index];
		if (quote) {
			if (character === quote) {
				quote = '';
			}
		} else if (character === '"' || character === "'") {
			quote = character;
		} else if (character === '>') {
			return index;
		}
	}
	return -1;
}

function parseAttributes(attributes: Map<string, string>, source: string): void {
	const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	let match: RegExpExecArray | null;
	while ((match = attributePattern.exec(source)) !== null) {
		const name = match[1]?.toLowerCase();
		if (!name || attributes.has(name)) {
			continue;
		}
		const value = match[2] ?? match[3] ?? match[4] ?? '';
		attributes.set(name, decodeHtmlEntities(value));
	}
}

function getAttribute(element: HtmlElement, name: string): string | undefined {
	return element.attributes.get(name);
}

function hasAttribute(element: HtmlElement, name: string): boolean {
	return element.attributes.has(name);
}

function textContent(node: HtmlNode): string {
	return collectText(node).replace(/\s+/g, ' ').trim();
}

function collectText(node: HtmlNode): string {
	if (node.kind === 'text') {
		return decodeHtmlEntities(node.text);
	}
	if (node.tag === 'script' || node.tag === 'style') {
		return '';
	}
	if (node.tag === 'br' || node.tag === 'hr') {
		return ' ';
	}
	const content = node.children.map((child) => collectText(child)).join('');
	return BLOCK_TAGS[node.tag] === true ? ` ${content} ` : content;
}

function decodeHtmlEntities(value: string): string {
	return value.replace(
		/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
		(entity, decimal: string | undefined, hexadecimal: string | undefined, named: string | undefined) => {
			if (named) {
				return NAMED_ENTITIES[named.toLowerCase()] ?? entity;
			}
			const codePoint = Number.parseInt(decimal ?? hexadecimal ?? '', hexadecimal ? 16 : 10);
			if (
				!Number.isFinite(codePoint) ||
				codePoint <= 0 ||
				codePoint > 0x10ffff ||
				(codePoint >= 0xd800 && codePoint <= 0xdfff)
			) {
				return '\ufffd';
			}
			return String.fromCodePoint(codePoint);
		}
	);
}
