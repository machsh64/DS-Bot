// Deep View's own tokens, all derived from the host theme through the --dsw-* bridge
// (`../styles.js`), so a card follows the theme, its accent and light/dark by itself.
const toneTokens = (name, source) => `
  --dvui-${name}-fg:${source}; --dvui-${name}-bg:color-mix(in srgb,${source} 8%,transparent); --dvui-${name}-border:color-mix(in srgb,${source} 30%,transparent);`;
// Green and amber are dot and bar colours; as text they need the theme's ink mixed in to be read.
const toneInk = (state) => `color-mix(in srgb,var(--dsw-alias-state-${state}-primary) 60%,var(--dsw-alias-label-primary))`;
// The first series takes the accent; the rest come from the host (`--bt-chart-*`), which keeps
// them apart from the accent, or else from the team inks.
const CHART_SERIES = ['tangerine', 'green', 'violet', 'sky', 'rose', 'yellow', 'brown'];
const FALLBACK_INKS = ['#f97316', '#16a34a', '#7c3aed', '#0284c7', '#e11d48', '#ca8a04', '#9a6b44'];
const themeStyles = `
.dvui-root {
  color-scheme: light;${toneTokens('accent', 'var(--dsw-alias-state-business-primary)')}${toneTokens('info', 'var(--dsw-alias-state-business-primary)')}${toneTokens('good', 'var(--dsw-alias-state-success-primary)')}${toneTokens('warn', 'var(--dsw-alias-state-warn-primary)')}${toneTokens('bad', 'var(--dsw-alias-state-error-primary)')}
  --dvui-good-ink:${toneInk('success')}; --dvui-warn-ink:${toneInk('warn')};
  --dvui-neutral-fg:var(--dsw-alias-label-tertiary); --dvui-neutral-bg:var(--dsw-alias-bg-layer-2); --dvui-neutral-border:var(--dsw-alias-border-l2);
  --dvui-chart-1:var(--dsw-alias-state-business-primary);
  ${CHART_SERIES.map((name, index) => `--dvui-chart-${index + 2}:var(--bt-chart-${index + 2},var(--bt-ink-${name},var(--dv-ink-${name},${FALLBACK_INKS[index]})));`).join(' ')}
  --dvui-radius-card:16px; --dvui-radius-ctl:10px;
  --dvui-ease-out:cubic-bezier(.16,1,.3,1);
  --dvui-dur-fast:120ms; --dvui-dur:200ms;
}
.dvui-root[data-dvui-scheme=dark],
.dvui-root:is(.dark, [data-theme=dark], [data-color-scheme=dark]) { color-scheme: dark; }
`;
export {
  themeStyles
};
