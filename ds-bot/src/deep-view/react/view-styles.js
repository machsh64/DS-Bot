const viewStyles = `
.dvui-root { min-width: 0; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 14px; line-height: 22px; }
.dvui-root * { box-sizing: border-box; }
.dvui-root .dvui-view { min-width: 0; display: flex; flex-direction: column; gap: 12px; margin: 12px 0; padding: 14px 16px; border-radius: var(--dvui-radius-card); background: var(--dsw-alias-bg-layer-1); border: 0; box-shadow: var(--dsw-elevation-stroke); animation: dvui-in var(--dvui-dur) ease-out backwards; }
.dvui-root .dvui-bare { gap: 12px; }
.dvui-root .dvui-bare-inline { padding: 0; background: transparent; box-shadow: none; border-radius: 0; }
.dvui-root .dvui-framed { width: 100%; }
.dvui-root .dvui-settled .dvui-option-label,.dvui-root .dvui-settled .dvui-option-desc { color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dvui-root .dvui-head-tools-only { margin-bottom: -6px; justify-content: flex-end; }
.dvui-root .dvui-title { flex: 1 1 0; min-width: 0; margin: 0; font-size: 14px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dvui-root .dvui-body { min-width: 0; }
.dvui-root .dvui-stack { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dvui-root .dvui-row { display: flex; flex-wrap: wrap; gap: 12px 24px; min-width: 0; align-items: flex-start; }
.dvui-root .dvui-row > * { flex: 1 1 160px; min-width: 0; }
.dvui-root .dvui-row > .dvui-metric { flex-basis: 120px; }
.dvui-root .dvui-metric { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.dvui-root .dvui-metric-label,.dvui-root .dvui-caption,.dvui-root .dvui-field-label,.dvui-root .dvui-input-label { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dvui-root .dvui-metric-delta { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-metric-delta[data-tone=good] { color: var(--dvui-good-ink); }
.dvui-root .dvui-metric-delta[data-tone=bad] { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-metric-trend { display: block; height: 44px; margin-top: 4px; }
.dvui-root .dvui-metric-trend svg { display: block; width: 120px; max-width: 100%; height: 44px; }
.dvui-root .dvui-metric-target { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-metric-target-bar { display: block; height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.dvui-root .dvui-metric-target-bar i { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-metric-value { font-size: 22px; line-height: 28px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-metric[data-tone=accent] .dvui-metric-value { color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-metric[data-tone=good] .dvui-metric-value { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-metric[data-tone=warn] .dvui-metric-value { color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-metric[data-tone=bad] .dvui-metric-value { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-muted { font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-muted * { font-size: inherit !important; line-height: inherit !important; color: inherit !important; }
.dvui-root .dvui-table-wrap { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dvui-root .dvui-table { margin-inline: -8px; padding-inline: 8px; overflow-x: auto; }
.dvui-root .dvui-table table { border-collapse: collapse; min-width: 100%; font-size: 13px; line-height: 20px; }
.dvui-root .dvui-table th { padding: 0 16px 6px 0; font-size: 12px; line-height: 16px; font-weight: 500; text-align: start; white-space: nowrap; color: var(--dsw-alias-label-secondary); border-bottom: .5px solid var(--dsw-alias-border-l2); }
.dvui-root .dvui-table th.dvui-num { text-align: end; }
.dvui-root .dvui-table tbody th { padding: 7px 16px 7px 0; font-size: 13px; line-height: 20px; }
.dvui-root .dvui-table td { padding: 7px 16px 7px 0; max-width: 280px; vertical-align: top; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-table td p { margin: 0; }
.dvui-root .dvui-table tbody tr + tr > * { border-top: .5px solid var(--dsw-alias-border-l1); }
.dvui-root .dvui-table-sort { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
.dvui-root .dvui-table-sort:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-table tr > :last-child { padding-right: 0; }
.dvui-root .dvui-table tr:last-child > td, .dvui-root .dvui-table tbody tr:last-child > th { padding-bottom: 0; }
.dvui-root .dvui-table tr[data-highlight] { background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table tr[data-highlight] > :first-child { box-shadow: -8px 0 0 var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table tr[data-highlight] > :last-child { padding-bottom: 7px; box-shadow: 8px 0 0 var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-table-frozen .dvui-table th.dvui-table-sticky, .dvui-root .dvui-table-frozen .dvui-table td.dvui-table-sticky { position: sticky; left: 0; z-index: 2; background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-table-frozen .dvui-table tr[data-highlight] td.dvui-table-sticky { background: linear-gradient(var(--dsw-alias-bg-layer-2),var(--dsw-alias-bg-layer-2)),var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-table-bar { display: block; width: 72px; height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.dvui-root .dvui-table-bar i { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-table-spark { display: block; width: 72px; height: 24px; }
.dvui-root .dvui-table tbody th { font-weight: 400; border-bottom: 0; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-num { text-align: end; font-variant-numeric: tabular-nums; white-space: nowrap; }
.dvui-root .dvui-ask { flex: none; display: inline-flex; align-items: center; min-height: 22px; padding: 0 8px; border: .5px solid var(--dsw-alias-border-l3); border-radius: 999px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 20px; white-space: nowrap; cursor: pointer; }
.dvui-root .dvui-ask:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-ask-cell { width: 1%; padding: 4px 8px; text-align: end; vertical-align: middle; }
@media (hover: hover) { .dvui-root .dvui-table tbody tr:not(:hover):not(:focus-within) .dvui-ask { opacity: 0; } }
.dvui-root .dvui-progress { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dvui-root .dvui-progress-label { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-progress-label > span:first-child { color: var(--dsw-alias-label-primary); font-weight: 500; }
.dvui-root .dvui-progress-track { height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.dvui-root .dvui-progress-fill { height: 100%; border-radius: inherit; background: var(--dsw-alias-state-business-primary); transition: width .12s ease,background-color .12s ease; }
.dvui-root .dvui-progress[data-tone=good] .dvui-progress-fill { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress[data-tone=warn] .dvui-progress-fill { background: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress[data-tone=bad] .dvui-progress-fill { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress[data-tone=bad] .dvui-progress-label > span:last-child { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-steps { display: flex; flex-direction: column; margin: 0; padding: 0; list-style: none; }
.dvui-root .dvui-steps > .dvui-step.dvui-step { display: flex; gap: 10px; min-width: 0; margin: 0; padding: 0; }
.dvui-root .dvui-step-rail { flex: none; width: 8px; display: flex; flex-direction: column; align-items: center; }
.dvui-root .dvui-step-dot { flex: none; box-sizing: border-box; width: 7px; height: 7px; margin-top: 8px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); transition: background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-step[data-status=pending] .dvui-step-dot { background: none; border: 1.5px solid var(--dsw-alias-border-l3); }
.dvui-root .dvui-step[data-status=active] .dvui-step-dot { background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-step[data-status=blocked] .dvui-step-dot { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-step-line { flex: 1 1 auto; min-height: 6px; width: 1px; margin: 3px 0 -5px; background: var(--dsw-alias-border-l2); }
.dvui-root .dvui-step-body { flex: 1 1 auto; min-width: 0; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 16px; padding-bottom: 6px; }
.dvui-root .dvui-step:last-child .dvui-step-body { padding-bottom: 0; }
.dvui-root .dvui-step-label { font-size: 14px; line-height: 22px; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-step[data-status=active] .dvui-step-label { font-weight: 600; }
.dvui-root .dvui-step[data-status=blocked] .dvui-step-label { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-step[data-status=pending] .dvui-step-label { color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-step-note { font-size: 12px; line-height: 22px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-step-detail { flex: 1 0 100%; }
.dvui-root .dvui-step-time { margin-left: 8px; font-size: 11px; line-height: 16px; font-weight: 400; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-step-detail > summary { cursor: pointer; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-step-detail > summary:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-callout { display: flex; gap: 8px; padding: 12px 14px; border-radius: var(--dvui-radius-ctl); background: var(--dvui-info-bg); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-callout[data-tone=good] { background: var(--dvui-good-bg); }
.dvui-root .dvui-callout[data-tone=warn] { background: var(--dvui-warn-bg); }
.dvui-root .dvui-callout[data-tone=bad] { background: var(--dvui-bad-bg); }
.dvui-root .dvui-callout-icon { flex: none; display: flex; padding-top: 3px; color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-callout[data-tone=good] .dvui-callout-icon { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-callout[data-tone=warn] .dvui-callout-icon { color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-callout[data-tone=bad] .dvui-callout-icon { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-callout > div { flex: 1 1 auto; min-width: 0; }
.dvui-root .dvui-sources { display: flex; flex-wrap: wrap; gap: 6px; }
.dvui-root .dvui-source { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; min-height: 20px; padding: 2px 6px; border-radius: 4px; background: var(--bt-tag-bg,var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; transition: background-color var(--dvui-dur-fast) ease-out,color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-source:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-sources-numbered { flex-direction: column; align-items: flex-start; gap: 4px; }
.dvui-root .dvui-sources-numbered .dvui-source { position: relative; overflow: visible; min-width: 0; max-width: 100%; }
.dvui-root .dvui-sources-numbered .dvui-source-number { flex: none; }
.dvui-root .dvui-sources-numbered .dvui-source-label, .dvui-root .dvui-sources-numbered .dvui-source-domain { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dvui-root .dvui-source-number { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.dvui-root .dvui-source-domain { color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-source-preview { position: absolute; left: 0; top: calc(100% + 6px); z-index: 3; display: none; flex-direction: column; gap: 2px; max-width: 320px; padding: 8px 10px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); box-shadow: var(--dsw-elevation-panel); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: normal; overflow-wrap: anywhere; }
.dvui-root .dvui-source:hover .dvui-source-preview, .dvui-root .dvui-source:focus-visible .dvui-source-preview { display: flex; }
.dvui-root .dvui-input-row { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.dvui-root .dvui-input-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.dvui-root .dvui-input-value { font-size: 15px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-range { appearance: none; width: 100%; height: 20px; margin: 0; background: transparent; cursor: pointer; }
.dvui-root .dvui-range:disabled { cursor: default; opacity: .55; }
.dvui-root .dvui-range::-webkit-slider-runnable-track { height: 6px; border-radius: 999px; background: linear-gradient(to right, var(--dsw-alias-state-business-primary) var(--_dvui-fill, 0%), var(--dsw-alias-bg-layer-2) var(--_dvui-fill, 0%)); }
.dvui-root .dvui-range::-moz-range-track { height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-range::-moz-range-progress { height: 6px; border-radius: 999px; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-range::-webkit-slider-thumb { appearance: none; width: 16px; height: 16px; margin-top: -5px; border-radius: 50%; background: var(--bt-knob,var(--dv-knob,#fff)); box-shadow: 0 1px 3px rgba(0,0,0,.25),0 0 0 .5px rgba(0,0,0,.12); }
.dvui-root .dvui-range::-moz-range-thumb { width: 16px; height: 16px; border: 0; border-radius: 50%; background: var(--bt-knob,var(--dv-knob,#fff)); box-shadow: 0 1px 3px rgba(0,0,0,.25),0 0 0 .5px rgba(0,0,0,.12); }
.dvui-root .dvui-range:active:not(:disabled)::-webkit-slider-thumb { box-shadow: 0 1px 3px rgba(0,0,0,.25),0 0 0 6px color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent); }
.dvui-root .dvui-range:active:not(:disabled)::-moz-range-thumb { box-shadow: 0 1px 3px rgba(0,0,0,.25),0 0 0 6px color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent); }
.dvui-root .dvui-range:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 calc(2px + var(--dsw-focus-ring-width)) var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dvui-root .dvui-range:focus-visible::-moz-range-thumb { box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 calc(2px + var(--dsw-focus-ring-width)) var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dvui-root .dvui-number { display: flex; align-items: center; gap: 8px; max-width: 220px; }
.dvui-root .dvui-unit { flex: none; font-size: 13px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-seg { position: relative; display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 10px; background: var(--bt-seg-track,var(--dsw-alias-bg-layer-2)); }
.dvui-root .dvui-choice-seg { align-self: flex-start; max-width: 100%; }
.dvui-root .dvui-seg button { position: relative; z-index: 1; flex: 0 1 auto; min-height: 30px; padding: 5px 12px; border: 0; border-radius: 8px; background: none; font: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer; overflow-wrap: anywhere; transition: color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-seg button:hover:not(:disabled):not([aria-pressed=true]) { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-seg button[aria-pressed=true] { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-seg-indicator { position: absolute; z-index: 0; top: 0; left: 0; width: 0; border-radius: 8px; background: var(--bt-seg-thumb,var(--dsw-alias-bg-layer-1)); box-shadow: 0 1px 3px rgba(0,0,0,.08); transition: transform var(--dvui-dur) var(--dvui-ease-out),width var(--dvui-dur) var(--dvui-ease-out),height var(--dvui-dur) var(--dvui-ease-out); pointer-events: none; }
@media (pointer: coarse) {
  .dvui-root .dvui-range { height: 32px; }
  .dvui-root .dvui-range::-webkit-slider-thumb { width: 24px; height: 24px; margin-top: -9px; }
  .dvui-root .dvui-range::-moz-range-thumb { width: 24px; height: 24px; }
}
.dvui-root .dvui-radios,.dvui-root .dvui-checks { display: flex; flex-direction: column; gap: 2px; }
.dvui-root .dvui-radio,.dvui-root .dvui-check-option { display: flex; align-items: center; gap: 8px; min-height: 30px; padding: 4px 8px; margin: 0 -8px; border: 0; border-radius: 8px; background: none; font: inherit; font-size: 14px; line-height: 20px; text-align: start; color: inherit; cursor: pointer; transition: background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-radio:hover:not(:disabled),.dvui-root .dvui-check-option:hover:not(:disabled),.dvui-root .dvui-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-radio-dot { flex: none; width: 16px; height: 16px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l2); transition: box-shadow var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-radio[aria-checked=true] .dvui-radio-dot { box-shadow: inset 0 0 0 5px var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-check-box { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 4px; box-shadow: inset 0 0 0 1.5px var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary-foreground); transition: background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-check-option[aria-checked=true] .dvui-check-box { box-shadow: none; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-custom-row { display: flex; align-items: center; gap: 8px; min-width: 0; margin-top: 2px; }
.dvui-root .dvui-custom-row > .dvui-radio,.dvui-root .dvui-custom-row > .dvui-check-option { flex: none; margin: 0; padding: 4px; }
.dvui-root .dvui-custom-input { flex: 1 1 auto; min-height: 30px; padding: 4px 10px; }
.dvui-root .dvui-toggle { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 28px; }
.dvui-root .dvui-toggle .dvui-input-label { font-size: 14px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-switch { position: relative; flex: none; width: 36px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l2); cursor: pointer; transition: background-color .15s ease; }
.dvui-root .dvui-switch::after { content: ""; position: absolute; inset: -12px -4px; }
.dvui-root .dvui-switch[aria-checked=true] { background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-switch-knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--bt-knob,var(--dv-knob,#fff)); box-shadow: 0 1px 3px rgba(0,0,0,.2); transition: transform .15s ease; }
.dvui-root .dvui-switch[aria-checked=true] .dvui-switch-knob { transform: translateX(16px); }
.dvui-root .dvui-options { display: flex; flex-direction: column; gap: 2px; min-width: 0; margin: 0 -8px; }
.dvui-root .dvui-option { position: relative; display: flex; align-items: flex-start; gap: 12px; width: 100%; min-width: 0; margin: 0; border: 0; border-radius: 12px; background: transparent; padding: 9px 8px; font: inherit; color: inherit; text-align: start; cursor: pointer; transition: background-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-option + .dvui-option::before { content: ""; position: absolute; left: 8px; right: 8px; top: -1px; height: 1px; background: color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent); pointer-events: none; }
.dvui-root .dvui-option:has(.dvui-key) + .dvui-option::before { left: calc(var(--dv-key,24px) + 20px); }
.dvui-root button.dvui-option:hover::before,.dvui-root button.dvui-option:hover + .dvui-option::before,.dvui-root .dvui-option[aria-pressed=true]::before,.dvui-root .dvui-option[aria-pressed=true] + .dvui-option::before { opacity: 0; }
.dvui-root .dvui-option:has(.dvui-option-desc) { --dv-key: 34px; }
.bt-q-settled .dvui-root .dvui-option { padding: 4px 8px; }
.dvui-root .dvui-option-custom { align-items: center; cursor: text; }
.dvui-root .dvui-option[aria-pressed=true],.dvui-root .dvui-option[data-selected] { background: var(--dsw-alias-interactive-bg-active); }
.dvui-root .dvui-key { flex: none; width: var(--dv-key,24px); height: var(--dv-key,24px); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; line-height: var(--dv-key,24px); text-align: center; font-variant-numeric: tabular-nums; transition: background-color var(--dvui-dur-fast) ease-out,color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-option:has(.dvui-option-desc) .dvui-key { margin-top: 2px; border-radius: 10px; font-size: 13px; }
.dvui-root .dvui-option-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; padding-top: 2px; }
.dvui-root .dvui-option:has(.dvui-option-desc) .dvui-option-body { padding-top: 0; }
.dvui-root .dvui-option-label { font-size: 14px; line-height: 20px; font-weight: 500; overflow-wrap: anywhere; }
.dvui-root .dvui-option-desc { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dvui-root .dvui-check { flex: none; display: inline-flex; align-items: center; padding-top: 2px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-input { width: 100%; min-width: 0; min-height: 32px; padding: 5px 11px; border: .5px solid var(--dsw-alias-border-l2); border-radius: 8px; outline: none; background: none; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 20px; transition: border-color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-input::placeholder { color: var(--dsw-alias-label-dimmed); }
.dvui-root .dvui-input:focus-visible { border-color: color-mix(in srgb,var(--dsw-alias-label-primary) 30%,transparent); outline: none; }
.dvui-root .dvui-option-custom .dvui-custom-input,.dvui-root .dvui-option-custom .dvui-custom-input:focus-visible { flex: 1 1 auto; min-height: 24px; padding: 0; border: 0; border-radius: 0; }
.dvui-root .dvui-option-custom:focus-within .dvui-key { background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-foreground); }
.dvui-root .dvui-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding-top: 2px; }
.dvui-root .dvui-submit,.dvui-root .dvui-button { flex: none; }
.dvui-root button:disabled { opacity: .45; cursor: default; }
/* An answer that lands at once does not dim the options first. */
.dvui-root button.dvui-option:disabled { transition: opacity .15s ease .3s; }
.dvui-root .dvui-badge { display: inline-flex; align-items: center; min-height: 20px; padding: 1px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-badge[data-tone=good] { background: var(--dvui-good-bg); color: var(--dvui-good-ink); }
.dvui-root .dvui-badge[data-tone=warn] { background: var(--dvui-warn-bg); color: var(--dvui-warn-ink); }
.dvui-root .dvui-badge[data-tone=bad] { background: var(--dvui-bad-bg); color: var(--dvui-bad-fg); }
.dvui-root .dvui-badge[data-tone=accent] { background: var(--dvui-accent-bg); color: var(--dvui-accent-fg); }
.dvui-root .dvui-row > .dvui-badge { flex: none; }
.dvui-root .dvui-row:not(:has(> :not(.dvui-badge))) { column-gap: 8px; }
.dvui-root .dvui-settled-bar { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 34px; margin: 0; padding: 6px 10px; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px; text-align: start; cursor: pointer; }
.dvui-root .dvui-settled-bar:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-settled-check { flex: none; display: inline-flex; align-items: center; color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-settled-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); font-weight: 500; }
.dvui-root .dvui-settled-toggle { flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-view.dvui-collapsed { gap: 0; padding: 0; background: transparent; box-shadow: none; }
.dvui-root .dvui-view.dvui-collapsed > .dvui-head,.dvui-root .dvui-view.dvui-collapsed > .dvui-body,.dvui-root .dvui-view.dvui-collapsed > .dvui-local-note { display: none; }
.dvui-root .dvui-fence-collapsed { margin: 10px 0; }
.dvui-root .dvui-fence-collapsed > .dvui-view,.dvui-root .dvui-fence-collapsed > .dvui-status { display: none; }
.dvui-root .dvui-dock-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: .5px solid var(--dsw-alias-border-l2); font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-tools { position: relative; flex: none; align-self: center; }
.dvui-root .dvui-more,.dvui-root .dvui-dismiss { width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; justify-content: center; cursor: pointer; }
.dvui-root .dvui-more:hover,.dvui-root .dvui-dismiss:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-menu { position: absolute; top: 32px; right: 0; z-index: 6; min-width: 180px; padding: 6px; border-radius: var(--dsw-radius-md); background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); display: flex; flex-direction: column; gap: 2px; }
.dvui-root .dvui-menu button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 30px; text-align: left; border: 0; background: none; border-radius: var(--dsw-radius-sm); padding: 6px 8px; font: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dvui-root .dvui-menu button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-menu-label { padding: 2px 8px; font-size: 11px; line-height: 14px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-local-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-chart { position: relative; margin: 0; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.dvui-root .dvui-chart-plot { position: relative; min-width: 0; }
.dvui-root .dvui-chart-svg { display: block; overflow: visible; outline: none; font-family: inherit; }
.dvui-root .dvui-chart-svg text { pointer-events: none; }
.dvui-root .dvui-chart-grid { stroke: var(--dsw-alias-border-l1); stroke-width: 1; stroke-dasharray: 3 3; }
.dvui-root .dvui-chart-tick { font-size: 10px; fill: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-label,.dvui-root .dvui-chart-value { font-size: 11px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-value { font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-center { font-size: 15px; font-weight: 600; fill: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-center-name { font-size: 11px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-mark { transition: opacity var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-chart-mark[data-dim],.dvui-root .dvui-chart-scatter-point[data-dim] { opacity: .28; }
.dvui-root .dvui-chart-scatter-point { cursor: pointer; transition: opacity var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-chart-scatter-selected { stroke: var(--dsw-alias-label-primary); stroke-width: 1.75; }
.dvui-root .dvui-chart-status { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-chart-line { fill: none; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.dvui-root .dvui-chart-guide { stroke: var(--dsw-alias-border-l3); stroke-width: 1; }
.dvui-root .dvui-chart-target { stroke: var(--dsw-alias-label-tertiary); stroke-width: 1.5; stroke-dasharray: 5 4; }
.dvui-root .dvui-chart-annotation { font-size: 11px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-annotation-dot { fill: var(--dsw-alias-label-primary); }
.dvui-root .dvui-chart-hit { fill: transparent; }
.dvui-root .dvui-chart-tip { border: .5px solid var(--dsw-alias-border-l2); box-shadow: 0 10px 20px -3px rgba(0,0,0,.1),0 4px 6px -4px rgba(0,0,0,.1); position: absolute; z-index: 6; pointer-events: none; transform: translate(var(--_dvui-tip-x, -50%), var(--_dvui-tip-y, calc(-100% - 8px))); display: flex; flex-direction: column; gap: 3px; padding: 6px 10px; border-radius: var(--dsw-radius-md); background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); font-size: 12px; line-height: 16px; white-space: nowrap; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-chart-tip span { display: flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-chart-tip-box { position: absolute; z-index: 6; transform: translate(var(--_dvui-tip-x, -50%), var(--_dvui-tip-y, calc(-100% - 8px))); display: flex; flex-direction: column; align-items: flex-start; gap: 4px; pointer-events: none; }
.dvui-root .dvui-chart-tip-box .dvui-chart-tip { position: static; transform: none; }
.dvui-root .dvui-chart-ask { pointer-events: auto; }
.dvui-root .dvui-chart-tip i,.dvui-root .dvui-chart-key i { flex: none; width: 8px; height: 8px; border-radius: 50%; }
.dvui-root .dvui-chart-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; padding-right: 32px; }
.dvui-root .dvui-chart-key { display: inline-flex; align-items: center; gap: 6px; min-height: 20px; padding: 0; border: 0; background: none; font: inherit; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: opacity var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-chart-key[aria-pressed=false],.dvui-root .dvui-chart-key[data-dim] { opacity: .4; }
.dvui-root .dvui-chart-legend-list { flex-direction: column; flex-wrap: nowrap; gap: 6px; padding: 0; min-width: 0; }
.dvui-root .dvui-chart-legend-list .dvui-chart-key { cursor: default; width: 100%; }
.dvui-root .dvui-chart-key-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-chart-key-value { flex: none; font-variant-numeric: tabular-nums; }
.dvui-root .dvui-chart-donut { display: flex; flex-direction: column; align-items: center; gap: 12px; }
.dvui-root .dvui-chart-donut-beside { flex-direction: row; align-items: center; justify-content: center; gap: 24px; }
.dvui-root .dvui-chart-donut-beside .dvui-chart-legend-list { flex: 1 1 auto; max-width: 280px; }
.dvui-root .dvui-chart-copied { position: absolute; top: 2px; right: 36px; font-size: 12px; line-height: 16px; color: var(--dvui-good-ink); }
.dvui-root .dvui-unknown { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dvui-root .dvui-tool-loading, .dvui-root.dvui-tool-loading { padding: 6px 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dvui-root.dvui-dock { width: 100%; padding: 12px 14px; box-sizing: border-box; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-stroke); }
.dvui-root.dvui-dock .dvui-view, .dvui-root .dvui-view.dvui-embedded { margin: 0; padding: 0; border: 0; background: transparent; box-shadow: none; border-radius: 0; }
.dvui-root.dvui-activity .dvui-steps .dvui-step[data-status=pending] { display: none; }
.dvui-root.dvui-activity .dvui-steps .dvui-step[data-status=done] { display: none; }
.dvui-root.dvui-activity .dvui-title { font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.dvui-root.dvui-activity .dvui-view { gap: 4px; }
.dvui-root .dvui-status { margin: 6px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-draft-choice { margin-top: 10px; padding-top: 10px; border-top: .5px solid var(--dsw-alias-border-l2); }
.dvui-root .dvui-draft-choice > p { margin: 0 0 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root.dvui-selection { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 2px; max-width: 100%; padding: 3px; border: .5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); }
.dvui-root .dvui-selection-action { min-height: 26px; padding: 0 9px; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 20px; white-space: nowrap; cursor: pointer; }
.dvui-root .dvui-selection-action:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-selection .dvui-draft-choice { margin: 0; padding: 2px 4px 4px; border-top: 0; }
.dvui-root .dvui-selection .dvui-actions { padding-top: 0; }
.dvui-root .dvui-selection .dvui-tool-error { margin: 2px 6px; }
.dvui-root .dvui-fence { min-width: 0; }
.dvui-fence-card > .dvui-view { box-sizing: border-box; width: 560px; max-width: 100%; }
.dvui-root .dvui-fence-pending { display: flex; align-items: center; gap: 10px; min-height: 36px; margin: 12px 0; padding: 8px 14px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); border: .5px dashed var(--dsw-alias-border-l3); color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-fence-title { margin: 0; color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; line-height: 20px; }
.dvui-root .dvui-fence-hint { flex: none; }
.dvui-root .dvui-fence-failed { margin: 12px 0; padding: 10px 14px; border-radius: var(--dsw-radius-md); border: .5px solid var(--dsw-alias-border-l3); border-left: 3px solid var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-fence-source { margin: 6px 0 0; }
.dvui-root .dvui-fence-source > summary { cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-fence-code { margin-top: 8px; }
.dvui-root .dvui-legacy-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.dvui-root .dvui-legacy-summary { margin: 0; padding-left: 18px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-tool-error, .dvui-root.dvui-tool-error { margin: 4px 0; color: var(--dsw-alias-label-error); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-canvas-card { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; padding: 10px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-canvas-card-head { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px; min-width: 0; }
.dvui-canvas-inline-shell, .dvui-root .dvui-canvas-inline-shell { box-sizing: border-box; width: 560px; max-width: 100%; min-width: 0; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2, var(--bt-line)); border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-base, var(--bt-card)); }
.dvui-root .dvui-canvas-card-title { color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; line-height: 20px; overflow-wrap: anywhere; }
.dvui-root .dvui-canvas-card-path { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dvui-root .dvui-canvas-card-notice { margin: 2px 0 0; padding: 6px 10px; border-radius: var(--dsw-radius-sm); border-left: 2px solid var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dvui-root.dvui-canvas { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 240px; }
.dvui-root.dvui-canvas.dvui-canvas-inline { height: auto; min-height: 80px; }
.dvui-root .dvui-canvas-frame { flex: 1 1 auto; display: block; width: 100%; min-height: 240px; border: none; background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-canvas-frame-inline { flex: none; min-height: 80px; max-height: 1600px; overflow: hidden; }
.dvui-root .dvui-canvas-status { flex: 1 1 auto; margin: 0; padding: 10px; color: var(--dsw-alias-label-secondary); white-space: normal; }
.dvui-root .dvui-canvas-errors { flex: none; max-height: 45%; overflow-y: auto; padding: 8px 10px; border-top: .5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.dvui-root .dvui-canvas-errors-list { margin: 0; padding: 0 0 0 18px; color: var(--dsw-alias-label-error); font-size: 12px; line-height: 18px; }
.dvui-root .dvui-canvas-errors-list li { overflow-wrap: anywhere; white-space: pre-wrap; }
.dvui-root .dvui-canvas-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.dvui-root button:focus-visible,.dvui-root a:focus-visible,.dvui-root input:focus-visible,.dvui-root textarea:focus-visible,.dvui-root summary:focus-visible,.dvui-root .dvui-chart-svg:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-range:focus-visible,.dvui-root .dv-q-input:focus-visible { outline: none; }
@media (hover: hover) { .dvui-root .dvui-tools:not(:focus-within):not([data-open]) { opacity: 0; } .dvui-root .dvui-view:hover .dvui-tools { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .dvui-root,.dvui-root *,.dvui-root *::before,.dvui-root *::after { animation: none !important; transition: none !important; } }
@keyframes dvui-in { from { opacity: 0; } }
@keyframes dvui-shimmer { from { transform: translateX(-110%); } to { transform: translateX(240%); } }
.dvui-root .dvui-view.dvui-bare-inline { animation: none; }
.dvui-root .dvui-view[data-dvui-streaming] .dvui-stack > *,.dvui-root .dvui-view[data-dvui-streaming] .dvui-row > * { animation: dvui-in var(--dvui-dur) ease-out backwards; }
.dvui-root .dvui-skeleton { position: relative; display: flex; flex-direction: column; justify-content: center; gap: 8px; min-width: 0; padding: 10px 12px; overflow: hidden; border-radius: var(--dvui-radius-ctl); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-skeleton::after { content: ""; position: absolute; inset: 0; width: 42%; background: linear-gradient(90deg,transparent,color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent),transparent); animation: dvui-shimmer 1.4s ease-in-out infinite; pointer-events: none; }
.dvui-root .dvui-skeleton-bar { display: block; flex: none; height: 10px; border-radius: 999px; background: color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent); }
.dvui-root .dvui-skeleton[data-dvui-skeleton=metric] .dvui-skeleton-bar:last-child { height: 26px; }
.dvui-root .dvui-skeleton[data-dvui-skeleton=rows] .dvui-skeleton-bar { height: 14px; }
.dvui-root .dvui-skeleton[data-dvui-skeleton=chart] .dvui-skeleton-bar { flex: 1 1 auto; height: auto; min-height: 100px; border-radius: var(--dsw-radius-sm); }
.dvui-root .dvui-image { display: flex; flex-direction: column; gap: 6px; min-width: 0; margin: 0; }
.dvui-root .dvui-image-img { display: block; max-width: 100%; height: auto; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-image-fallback { display: flex; align-items: center; justify-content: center; min-height: 96px; padding: 12px; border: .5px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; text-align: center; overflow-wrap: anywhere; }
.dvui-root .dvui-tabs { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dvui-root .dvui-tablist { display: flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 10px; background: var(--bt-seg-track,var(--dsw-alias-bg-layer-2)); align-self: flex-start; max-width: 100%; }
.dvui-root .dvui-tab { flex: 0 1 auto; min-height: 30px; padding: 5px 12px; border: 0; border-radius: 8px; background: none; font: inherit; font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer; overflow-wrap: anywhere; transition: color var(--dvui-dur-fast) ease-out; }
.dvui-root .dvui-tab:hover:not([aria-selected=true]) { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-tab[aria-selected=true] { background: var(--bt-seg-thumb,var(--dsw-alias-bg-layer-1)); box-shadow: 0 1px 3px rgba(0,0,0,.08); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-tabpanel { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.dvui-root .dvui-tabpanel:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-tabpanel[hidden] { display: none; }
.dvui-root .dvui-progress-segments { display: flex; gap: 2px; }
.dvui-root .dvui-progress-segments .dvui-progress-fill { min-width: 2px; box-shadow: none; }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=neutral] { background: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=good] { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=warn] { background: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=bad] { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress-segments .dvui-progress-fill[data-tone=accent] { background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-progress-legend { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-progress-legend i { display: inline-block; width: 8px; height: 8px; margin-right: 4px; border-radius: 50%; background: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-progress-legend i[data-tone=good] { background: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress-legend i[data-tone=warn] { background: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress-legend i[data-tone=bad] { background: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress-legend i[data-tone=neutral] { background: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-progress-ring { align-items: center; justify-content: center; }
.dvui-root .dvui-progress-ring-figure { position: relative; display: flex; }
.dvui-root .dvui-progress-ring-track { stroke: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-business-primary); transition: stroke-dasharray .15s ease; }
.dvui-root .dvui-progress[data-tone=good] .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-progress[data-tone=warn] .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-progress[data-tone=bad] .dvui-progress-ring-fill { stroke: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-progress-ring-value { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); font-size: 13px; line-height: 18px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-icon-action { flex: none; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-secondary); display: flex; align-items: center; justify-content: center; cursor: pointer; }
.dvui-root .dvui-icon-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-card-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
`;
export {
  viewStyles
};
