import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import React, { act } from 'react';
import { z } from 'zod';
import { Window } from 'happy-dom';
import { OpenCode, type FormField } from '@opencode/client';

const realFetch = globalThis.fetch;
globalThis.fetch = async (request) => {
    const url = new URL(request instanceof Request ? request.url : String(request), 'http://localhost/');
    if (url.pathname === '/api/location') {
        return Response.json({ directory: '/repo', project: { directory: '/repo' } });
    }
    return Response.json([]);
};

const browser = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    Node: browser.Node,
    Element: browser.Element,
    HTMLElement: browser.HTMLElement,
    HTMLTextAreaElement: browser.HTMLTextAreaElement,
    Event: browser.Event,
    KeyboardEvent: browser.KeyboardEvent,
    CustomEvent: browser.CustomEvent,
    localStorage: browser.localStorage,
    sessionStorage: browser.sessionStorage,
    MutationObserver: browser.MutationObserver,
    ResizeObserver: browser.ResizeObserver,
    IntersectionObserver: browser.IntersectionObserver,
    DOMParser: browser.DOMParser,
    customElements: browser.customElements,
    IS_REACT_ACT_ENVIRONMENT: true,
});

type UiBlockAnswer = import('./uiBlocks/answer').UiBlockAnswer;
type UiBlockAnswerData = import('./uiBlocks/answer').UiBlockAnswerData;
type PageHost = { kind: 'page'; submit: ((answer: UiBlockAnswer) => Promise<void>) | null; answered: UiBlockAnswerData | null };
type UiBlockHost = import('./uiBlocks/UiBlock').UiBlockHost;
type FormValues = import('./formCardState').FormValues;

const PROGRAM = 'root = Stack([choice])\nchoice = Choice("Pick", ["Blue", "Red"])';
const FENCE_DESCRIPTION = `Pick one:\n\`\`\`openui-lang\n${PROGRAM}\n\`\`\`\nThen continue.`;

const fakeAnswer: UiBlockAnswer = {
    summary: 'Blue · color',
    data: { button: 'Blue', value: 'color', values: { note: 'cool' }, note: 'lined up' },
};
const expectedAnswerJson = JSON.stringify({
    summary: 'Blue · color',
    button: 'Blue',
    value: 'color',
    values: { note: 'cool' },
    note: 'lined up',
});

let blockProps: { source: string; complete: boolean; host: PageHost } | null = null;

function pageHostOf(host: UiBlockHost): PageHost {
    if (host.kind !== 'page') throw new Error('Expected a page host');
    return host;
}

function StubUiBlock({ source, complete, host }: { source: string; complete: boolean; host: UiBlockHost }) {
    const pageHost = pageHostOf(host);
    blockProps = { source, complete, host: pageHost };
    return (
        <div data-testid="ui-block" data-source={source}>
            <button type="button" onClick={() => { void pageHost.submit?.(fakeAnswer); }}>answer-block</button>
        </div>
    );
}

const { createRoot } = await import('react-dom/client');
const { I18nProvider } = await import('@/lib/i18n');
const { useUIStore } = await import('@/stores/useUIStore');
const { FormFieldControl } = await import('./FormFieldControl');
const { buildFormAnswer, fieldAnswer, initialFormValues, valueOf } = await import('./formCardState');
const { extractOpenUiBlock } = await import('./formOpenUi');
const { uiBlockAnswerData } = await import('./uiBlocks/answer');
const { SyncRuntimeContext } = await import('@/sync/sync-runtime-context');
const { ChildStoreManager } = await import('@/sync/child-store');
const { SessionMessageLoader } = await import('@/sync/session-message-loader');
const { getRuntimeKey } = await import('@/lib/runtime-switch');
const { opencodeClient } = await import('@/lib/opencode/client');

const childStores = new ChildStoreManager();
const runtimeKey = getRuntimeKey();
const syncRuntime = {
    childStores,
    runtimeKey,
    sdk: OpenCode.make({ baseUrl: browser.location.origin, fetch: globalThis.fetch }),
    messageLoader: new SessionMessageLoader(childStores, { sdk: opencodeClient, runtimeKey }),
    currentDirectory: { get: () => '/repo', subscribe: () => () => undefined },
};

afterAll(() => {
    syncRuntime.messageLoader.dispose();
    childStores.disposeAll();
    globalThis.fetch = realFetch;
});

const mounted: Array<{ root: ReturnType<typeof createRoot>; container: HTMLElement }> = [];

function mountControl(field: FormField, options: { initialText?: string } = {}) {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const calls: Array<{ key: string; patch: unknown }> = [];
    const seed: FormValues = initialFormValues([field]);
    if (options.initialText !== undefined) {
        seed[field.key] = { ...valueOf(seed, field.key), text: options.initialText };
    }
    let latest: FormValues = seed;

    function Harness() {
        const [values, setValues] = React.useState(() => seed);
        latest = values;
        return (
            <I18nProvider>
                <SyncRuntimeContext.Provider value={syncRuntime}>
                    <FormFieldControl
                        field={field}
                        values={values}
                        missing={[]}
                        showErrors={false}
                        isResponding={false}
                        updateValue={(key, patch) => {
                            calls.push({ key, patch });
                            setValues((previous) => ({ ...previous, [key]: { ...valueOf(previous, key), ...patch } }));
                        }}
                        onTextKeyDown={() => {}}
                        uiBlockComponent={StubUiBlock}
                    />
                </SyncRuntimeContext.Provider>
            </I18nProvider>
        );
    }

    return {
        container,
        calls,
        values: () => latest,
        render: () => act(async () => root.render(<Harness />)),
        unmount: async () => {
            const index = mounted.findIndex((entry) => entry.root === root);
            if (index !== -1) mounted.splice(index, 1);
            await act(async () => {
                root.unmount();
                container.remove();
            });
        },
    };
}

const stringField = (description: string): Extract<FormField, { type: 'string' }> => ({
    key: 'pick',
    type: 'string',
    title: 'Pick',
    description,
});

describe('form field OpenUI blocks', () => {
    afterEach(async () => {
        await act(async () => {
            for (const entry of mounted.splice(0)) {
                entry.root.unmount();
                entry.container.remove();
            }
        });
        blockProps = null;
        useUIStore.setState({ formOpenUiBlocks: false });
    });

    test('flag off: a fence description keeps the plain markdown path', async () => {
        expect(useUIStore.getInitialState().formOpenUiBlocks).toBe(false);
        useUIStore.setState({ formOpenUiBlocks: false });
        const control = mountControl(stringField(FENCE_DESCRIPTION));
        await control.render();

        expect(control.container.querySelector('[data-testid="ui-block"]')).toBeNull();
        expect(control.container.querySelector('.form-markdown')).not.toBeNull();
        expect(control.container.textContent).toContain('Pick one:');
        expect(control.container.querySelector('textarea')).not.toBeNull();
    });

    test('flag on: the fence renders as a OpenUI block and the prose stays markdown', async () => {
        useUIStore.setState({ formOpenUiBlocks: true });
        const control = mountControl(stringField(FENCE_DESCRIPTION));
        await control.render();

        expect(control.container.querySelector('.form-markdown')?.textContent).toContain('Pick one:');
        expect(control.container.textContent).not.toContain('root = Stack');
        const block = control.container.querySelector('[data-testid="ui-block"]');
        expect(block?.getAttribute('data-source')).toBe(PROGRAM);
        expect(blockProps?.source).toBe(PROGRAM);
        expect(blockProps?.complete).toBe(true);
        expect(blockProps?.host.kind).toBe('page');
        expect(blockProps?.host.submit).toBeInstanceOf(Function);
        expect(blockProps?.host.answered).toBeNull();
    });

    test('flag on: submitting the block writes the serialized answer as a Form.Value', async () => {
        useUIStore.setState({ formOpenUiBlocks: true });
        const field = stringField(FENCE_DESCRIPTION);
        const control = mountControl(field);
        await control.render();

        const button = control.container.querySelector<HTMLButtonElement>('[data-testid="ui-block"] button');
        if (!button) throw new Error('Missing stub submit button');
        await act(async () => {
            button.click();
            await Promise.resolve();
        });

        expect(control.calls).toEqual([{ key: 'pick', patch: { text: expectedAnswerJson } }]);
        expect(blockProps?.host.answered).toEqual(fakeAnswer.data);

        const answer = buildFormAnswer([field], control.values());
        expect(answer).toEqual({ pick: expectedAnswerJson });
        expect(answer.pick).toBe(expectedAnswerJson);
        expect(fieldAnswer(field, control.values())).toBe(expectedAnswerJson);
        const storedText = valueOf(control.values(), field.key).text;
        expect(storedText).toBe(expectedAnswerJson);
        const parsed: unknown = JSON.parse(storedText);
        expect(parsed).toEqual({
            summary: fakeAnswer.summary,
            button: fakeAnswer.data.button,
            value: fakeAnswer.data.value,
            values: fakeAnswer.data.values,
            note: fakeAnswer.data.note,
        });
        const wireData = uiBlockAnswerData.safeParse(parsed);
        expect(wireData.success).toBe(true);
        if (wireData.success) expect(wireData.data).toEqual(fakeAnswer.data);
    });

    test('flag on: a description with no fence stays on the markdown path', async () => {
        useUIStore.setState({ formOpenUiBlocks: true });
        const control = mountControl(stringField('Just a plain description.'));
        await control.render();

        expect(control.container.querySelector('[data-testid="ui-block"]')).toBeNull();
        expect(control.container.textContent).toContain('Just a plain description.');
    });

    test('flag on: a non-string field with a fence description stays on the markdown path', async () => {
        useUIStore.setState({ formOpenUiBlocks: true });
        const field: FormField = { key: 'count', type: 'number', title: 'Count', description: FENCE_DESCRIPTION };
        const control = mountControl(field);
        await control.render();

        expect(control.container.querySelector('[data-testid="ui-block"]')).toBeNull();
        expect(control.container.querySelector('.form-markdown')?.textContent).toContain('Pick one:');
    });

    test('flag on: string field with options stays markdown', async () => {
        useUIStore.setState({ formOpenUiBlocks: true });
        const field: FormField = {
            key: 'pick',
            type: 'string',
            title: 'Pick',
            description: FENCE_DESCRIPTION,
            options: [{ label: 'Blue', value: 'blue' }],
        };
        const control = mountControl(field);
        await control.render();

        expect(control.container.querySelector('[data-testid="ui-block"]')).toBeNull();
        expect(control.container.querySelector('.form-markdown')?.textContent).toContain('Pick one:');
    });

    test('flag on: answered state derives from stored value', async () => {
        useUIStore.setState({ formOpenUiBlocks: true });
        const field = stringField(FENCE_DESCRIPTION);

        const first = mountControl(field, { initialText: expectedAnswerJson });
        await first.render();
        expect(blockProps?.host.answered).toEqual(fakeAnswer.data);

        await first.unmount();

        const second = mountControl(field, { initialText: expectedAnswerJson });
        await second.render();
        expect(blockProps?.host.answered).toEqual(fakeAnswer.data);

        await second.unmount();

        const typed = mountControl(field, { initialText: 'just typed text, not JSON' });
        await typed.render();
        expect(blockProps?.host.answered).toBeNull();
    });

    test('the formOpenUiBlocks flag can be set and is persisted', () => {
        expect(useUIStore.getState().formOpenUiBlocks).toBe(false);
        useUIStore.getState().setFormOpenUiBlocks(true);
        expect(useUIStore.getState().formOpenUiBlocks).toBe(true);
        const partition = useUIStore.persist.getOptions().partialize;
        if (!partition) throw new Error('Expected a partialize option');
        const persisted = z.object({ formOpenUiBlocks: z.boolean() }).parse(partition(useUIStore.getState()));
        expect(persisted.formOpenUiBlocks).toBe(true);
    });

    test('the first fence is extracted and the remaining prose is kept', () => {
        const second = 'root = Stack([other])\nother = Text("Second")';
        const description = `Before\n\`\`\`openui-lang\n${PROGRAM}\n\`\`\`\nMiddle\n\`\`\`openui-lang\n${second}\n\`\`\`\nAfter`;
        expect(extractOpenUiBlock(description)).toEqual({
            code: PROGRAM,
            rest: `Before\nMiddle\n\`\`\`openui-lang\n${second}\n\`\`\`\nAfter`,
        });
        expect(extractOpenUiBlock('No fence here')).toBeNull();
        expect(extractOpenUiBlock('```openui-lang\nroot = Stack([])')).toBeNull();
    });
});
