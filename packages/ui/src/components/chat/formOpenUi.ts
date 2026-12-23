import type { UiBlockAnswer } from './uiBlocks/answer';

export interface ExtractedOpenUiBlock {
    code: string;
    rest: string;
}

const OPENING_FENCE = /^ {0,3}(`{3,}|~{3,})openui-lang[ \t]*$/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Removes the first ```openui-lang fenced block from a field description.
 * Returns the program source and any prose that remains around the fence.
 */
export function extractOpenUiBlock(description: string | undefined): ExtractedOpenUiBlock | null {
    if (!description) return null;
    const lines = description.split(/\r?\n/);
    let start = -1;
    let fence = '';
    for (let index = 0; index < lines.length; index++) {
        const match = OPENING_FENCE.exec(lines[index]);
        if (!match) continue;
        start = index;
        fence = match[1];
        break;
    }
    if (start === -1) return null;

    let end = -1;
    for (let index = start + 1; index < lines.length; index++) {
        const match = CLOSING_FENCE.exec(lines[index]);
        if (match && match[1][0] === fence[0] && match[1].length >= fence.length) {
            end = index;
            break;
        }
    }
    if (end === -1) return null;

    const code = lines.slice(start + 1, end).join('\n');
    if (code.trim().length === 0) return null;
    const rest = [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n').trim();
    return { code, rest };
}

/**
 * The structured OpenUI answer as stored in a string field's Form.Value.
 */
export function serializeOpenUiAnswer(answer: UiBlockAnswer): string {
    const { button, value, values, note } = answer.data;
    return JSON.stringify({
        summary: answer.summary,
        button,
        ...(value !== undefined ? { value } : {}),
        values,
        ...(note !== undefined ? { note } : {}),
    });
}
