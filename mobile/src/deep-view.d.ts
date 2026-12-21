declare module '*ds-bot/src/deep-view/core-lite.js' {
  export function compileFormula(source: string): { tree: unknown; names: string[] } | { error: string }
  export function createScope(inputs: Map<string, unknown>, lets: Map<string, unknown>): (name: string) => unknown
  export function evaluate(tree: unknown, lookup: (name: string) => unknown): { value: unknown } | { error: string }
  export function isFormula(value: unknown): boolean
  export function choiceValue(option: unknown): unknown
  export function inputDefault(node: unknown): unknown
  export function show(value: unknown): string
  export function asText(value: unknown): string
  export function viewAnswerText(view: unknown, answer: unknown): string
  export function validateViewAnswer(view: unknown, action: unknown, values: unknown): { error?: string }
  export function checkShownView(title: unknown, view: unknown): { title: string; view: unknown; interactive?: boolean } | { error: string }
  export function compileDeepUiLang(source: string, strict?: boolean, owner?: object):
    | { state: 'complete'; shown: { title: string; view: unknown } }
    | { state: 'partial'; shown?: { title: string; view: unknown }; title?: string }
    | { state: 'invalid'; error?: string }
}

declare module '*ds-bot/src/deep-view/fence-languages.js' {
  export const DEEP_VIEW_FENCE_LANGUAGES: readonly string[]
  export const DEEP_VIEW_HTML_FENCE_LANGUAGES: readonly string[]
  export function isDeepViewFenceLanguage(language: unknown): boolean
  export function isDeepViewHtmlFenceLanguage(language: unknown): boolean
}
