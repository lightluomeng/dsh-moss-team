export const PANEL_CSS = `
.moss-panel{position:relative;display:flex;flex-direction:column;box-sizing:border-box;width:100%;height:100%;min-height:360px;overflow:hidden;isolation:isolate;font-family:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#1a1a2e);background:var(--dsw-alias-bg-layer-2,#fff);--moss-border:var(--dsw-alias-border-l1,#e2e8f0);--moss-secondary:var(--dsw-alias-label-secondary,#555);--moss-caption:var(--dsw-alias-label-caption,#888);--moss-soft:var(--dsw-alias-bg-layer-1,#f7f8fa);--moss-danger:var(--dsw-alias-state-error-primary,#c0392b);--moss-warn:var(--dsw-alias-state-warn-primary,#f59e0b);--moss-info:var(--dsw-alias-state-business-primary,#4176e6);--moss-success:var(--dsw-alias-state-success-primary,#22c55e)}
.moss-panel *,.moss-panel *::before,.moss-panel *::after{box-sizing:border-box}
.moss-panel button,.moss-panel input,.moss-panel textarea,.moss-panel select{font:inherit;color:inherit}
.moss-panel button{cursor:pointer}
.moss-panel button:disabled{cursor:not-allowed;opacity:.55}
.moss-panel :focus-visible{outline:2px solid var(--moss-info);outline-offset:2px}
.moss-overlay-slot{display:contents}
.moss-slot:empty,.moss-banners.is-empty{display:none}
.moss-header{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:40px;padding:6px 10px;border-bottom:1px solid var(--moss-border);flex:0 0 auto}
.moss-header-title{display:flex;align-items:center;gap:8px;min-width:0}
.moss-title{font-size:14px;font-weight:650;line-height:20px}
.moss-connection{display:inline-flex;align-items:center;max-width:160px;padding:1px 7px;border-radius:999px;border:1px solid var(--moss-border);font-size:11px;line-height:16px;color:var(--moss-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.moss-connection-live{color:color-mix(in srgb,var(--moss-success) 70%,var(--dsw-alias-label-primary,#1a1a2e));border-color:color-mix(in srgb,var(--moss-success) 35%,var(--moss-border))}
.moss-connection-retrying,.moss-connection-resyncing{color:color-mix(in srgb,var(--moss-warn) 75%,var(--dsw-alias-label-primary,#1a1a2e));border-color:color-mix(in srgb,var(--moss-warn) 40%,var(--moss-border))}
.moss-connection-error{color:var(--moss-danger);border-color:color-mix(in srgb,var(--moss-danger) 35%,var(--moss-border))}
.moss-header-actions,.moss-toolbar-group,.moss-action-bar,.moss-dialog-actions,.moss-composer-actions,.moss-discussion-dispose,.moss-discussion-options{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.moss-button{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:26px;padding:2px 9px;border:1px solid var(--moss-border);border-radius:5px;background:transparent;color:inherit;white-space:nowrap;font-size:12px;line-height:18px}
.moss-button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 6%,transparent)}
.moss-button.is-active{background:color-mix(in srgb,var(--moss-info) 15%,var(--dsw-alias-bg-layer-2,#fff));border-color:color-mix(in srgb,var(--moss-info) 45%,var(--moss-border));color:color-mix(in srgb,var(--moss-info) 70%,var(--dsw-alias-label-primary,#1a2e))}
.moss-panel button.moss-button-primary{background:var(--dsw-alias-label-primary,#1a1a2e);color:var(--dsw-alias-bg-layer-2,#fff);border-color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}
.moss-panel button.moss-link-button{min-height:22px;padding:0 4px;border:0;border-radius:4px;background:transparent;color:color-mix(in srgb,var(--moss-info) 78%,var(--dsw-alias-label-primary,#1a1a2e));font-size:12px;text-decoration:underline;text-underline-offset:2px}
.moss-panel button.moss-drawer-close{color:var(--moss-secondary)}
.moss-banners{display:flex;flex-direction:column;gap:1px;flex:0 0 auto}
.moss-banner{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px;font-size:12px;line-height:18px;border-bottom:1px solid var(--moss-border);overflow-wrap:anywhere}
.moss-banner-warn{background:color-mix(in srgb,var(--moss-warn) 12%,var(--dsw-alias-bg-layer-2,#fff));color:color-mix(in srgb,var(--moss-warn) 55%,var(--dsw-alias-label-primary,#1a1a2e))}
.moss-banner-info{background:color-mix(in srgb,var(--moss-info) 9%,var(--dsw-alias-bg-layer-2,#fff));color:color-mix(in srgb,var(--moss-info) 65%,var(--dsw-alias-label-primary,#1a1a2e))}
.moss-banner-ok{background:color-mix(in srgb,var(--moss-success) 10%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-banner-error{background:color-mix(in srgb,var(--moss-danger) 10%,var(--dsw-alias-bg-layer-2,#fff));color:var(--moss-danger)}
.moss-panel-content{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;min-width:0}
.moss-metrics{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:6px;padding:8px 10px 2px;flex:0 0 auto}
.moss-metric{display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:0;padding:6px 8px;border:1px solid var(--moss-border);border-radius:7px;background:var(--moss-soft);text-align:left}
.moss-metric.is-active{border-color:color-mix(in srgb,var(--moss-info) 45%,var(--moss-border));background:color-mix(in srgb,var(--moss-info) 10%,var(--moss-soft))}
.moss-metric-label{font-size:11px;line-height:16px;color:var(--moss-secondary);white-space:nowrap}
.moss-metric-value{font-size:17px;line-height:22px;font-weight:650;font-variant-numeric:tabular-nums}
.moss-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 10px 6px;flex:0 0 auto}
.moss-toolbar .moss-button{min-height:24px;padding:1px 7px}
.moss-segmented{display:inline-flex;gap:0}
.moss-segmented .moss-button{border-radius:0;margin-left:-1px}
.moss-segmented .moss-button:first-child{border-radius:5px 0 0 5px;margin-left:0}
.moss-segmented .moss-button:last-child{border-radius:0 5px 5px 0}
.moss-activity-wrap{position:relative;display:inline-flex}
.moss-activity-trigger.is-active{border-color:color-mix(in srgb,var(--moss-info) 45%,var(--moss-border))}
.moss-activity-menu{position:absolute;top:calc(100% + 4px);left:0;z-index:30;display:grid;gap:2px;min-width:176px;padding:6px;border:1px solid var(--moss-border);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 8px 24px rgba(0,0,0,.16)}
.moss-activity-option{display:flex;align-items:center;justify-content:space-between;min-height:28px;padding:2px 8px;border:1px solid transparent;border-radius:5px;background:transparent;text-align:left}
.moss-activity-option:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 6%,transparent)}
.moss-activity-option.is-active{border-color:color-mix(in srgb,var(--moss-info) 35%,var(--moss-border));background:color-mix(in srgb,var(--moss-info) 11%,transparent)}
.moss-chip{display:inline-flex;align-items:center;gap:3px;max-width:100%;padding:0 6px;border:1px solid var(--moss-border);border-radius:4px;background:var(--moss-soft);font-size:11px;line-height:18px;color:var(--moss-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.moss-chip-focus{color:color-mix(in srgb,var(--moss-info) 75%,var(--dsw-alias-label-primary,#1a1a2e))}
.moss-chip-close{border:0;background:transparent;padding:0 2px;font-size:12px;line-height:16px}
.moss-chip-danger{color:var(--moss-danger);border-color:color-mix(in srgb,var(--moss-danger) 35%,var(--moss-border));background:color-mix(in srgb,var(--moss-danger) 8%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-list-wrap{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;padding:0 6px 8px}
.moss-list{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;border:1px solid var(--moss-border);border-radius:7px;background:var(--dsw-alias-bg-layer-2,#fff)}
.moss-paging-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:4px 4px 6px;font-size:12px;color:var(--moss-secondary)}
.moss-row{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(120px,auto);align-items:center;gap:8px;min-height:32px;padding:3px 8px 3px calc(8px + var(--moss-depth,0) * 16px);border-bottom:1px solid color-mix(in srgb,var(--moss-border) 60%,transparent);cursor:default}
.moss-row:last-child{border-bottom:0}
.moss-row:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 3.5%,transparent)}
.moss-row.is-selected{background:color-mix(in srgb,var(--moss-info) 9%,var(--dsw-alias-bg-layer-2,#fff));box-shadow:inset 3px 0 0 var(--moss-info)}
.moss-row.is-blocked{box-shadow:inset 3px 0 0 color-mix(in srgb,var(--moss-danger) 65%,var(--moss-border))}
.moss-row-title-cell{display:flex;align-items:flex-start;gap:2px;min-width:0}
.moss-row-caret{display:inline-flex;align-items:center;justify-content:center;flex:0 0 20px;width:20px;height:24px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--moss-secondary);font-size:11px}
.moss-row-caret:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 8%,transparent)}
.moss-row-caret-placeholder{display:inline-block;flex:0 0 20px;width:20px}
.moss-row-main{display:flex;flex-direction:column;min-width:0;gap:1px}
.moss-row-title-line{display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap}
.moss-row-title{min-width:0;max-width:100%;padding:0 2px;border:0;border-radius:3px;background:transparent;color:inherit;font-size:13px;line-height:20px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.moss-row-title:hover{text-decoration:underline;text-underline-offset:2px}
.moss-kind-chip{flex:0 0 auto}
.moss-flow-chip{max-width:160px}
.moss-truncated-mark{font-size:11px;color:var(--moss-warn)}
.moss-row-brief{font-size:11px;line-height:16px;color:var(--moss-caption);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-left:2px}
.moss-row-status{display:flex;align-items:center;gap:4px;justify-content:flex-end;white-space:nowrap}
.moss-status{display:inline-flex;align-items:center;justify-content:center;min-width:48px;height:20px;padding:0 6px;border-radius:999px;font-size:11px;line-height:18px;white-space:nowrap}
.moss-status-todo{color:color-mix(in srgb,var(--moss-warn) 60%,var(--dsw-alias-label-primary,#1a1a2e));background:color-mix(in srgb,var(--moss-warn) 15%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-status-inprocess{color:color-mix(in srgb,var(--moss-info) 70%,var(--dsw-alias-label-primary,#1a1a2e));background:color-mix(in srgb,var(--moss-info) 14%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-status-completed{color:color-mix(in srgb,var(--moss-success) 60%,var(--dsw-alias-label-primary,#1a1a2e));background:color-mix(in srgb,var(--moss-success) 14%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-block-mark{font-size:11px;line-height:18px;color:var(--moss-danger);white-space:nowrap}
.moss-row-meta{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;flex-wrap:wrap;font-size:11px;line-height:18px;color:var(--moss-secondary);white-space:nowrap}
.moss-row-progress,.moss-row-weight,.moss-attachment-count,.moss-children-unloaded,.moss-row-agent{display:inline-flex;align-items:center;max-width:110px;overflow:hidden;text-overflow:ellipsis}
.moss-row-progress{font-variant-numeric:tabular-nums}
.moss-children-unloaded{color:color-mix(in srgb,var(--moss-warn) 70%,var(--dsw-alias-label-primary,#1a1a2e))}
.moss-empty,.moss-error{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:24px 16px;text-align:center;color:var(--moss-secondary)}
.moss-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e)}
.moss-empty-hint{font-size:12px;color:var(--moss-caption)}
.moss-error{color:var(--moss-danger);align-items:flex-start;text-align:left;padding:12px}
.moss-loading-inline,.moss-muted{font-size:12px;color:var(--moss-caption)}
.moss-inline-error{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:5px 7px;border-radius:5px;border:1px solid color-mix(in srgb,var(--moss-danger) 24%,var(--moss-border));background:color-mix(in srgb,var(--moss-danger) 7%,var(--dsw-alias-bg-layer-2,#fff));color:var(--moss-danger);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.moss-events-view{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
.moss-events-scroll{flex:1 1 auto;min-height:0;overflow:auto;margin:0 10px 8px;border:1px solid var(--moss-border);border-radius:7px}
.moss-event-types{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.moss-event-type{max-width:180px;overflow:hidden;text-overflow:ellipsis}
.moss-event-row{padding:7px 9px;border-bottom:1px solid color-mix(in srgb,var(--moss-border) 70%,transparent)}
.moss-event-row:last-child{border-bottom:0}
.moss-event-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--moss-secondary)}
.moss-event-type{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--dsw-alias-label-primary,#1a1a2e)}
.moss-event-preview{margin-top:2px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
.moss-load-more-row{display:flex;justify-content:center;padding:8px}
.moss-list-end{padding:8px;text-align:center;font-size:11px;color:var(--moss-caption)}
.moss-drawer-layer,.moss-dialog-layer,.moss-discussion-layer{position:absolute;inset:0;z-index:20;display:flex;justify-content:flex-end}
.moss-drawer-scrim,.moss-dialog-scrim{position:absolute;inset:0;background:rgba(0,0,0,.12)}
.moss-drawer{position:relative;display:flex;flex-direction:column;width:75%;max-width:900px;min-width:0;height:100%;background:var(--dsw-alias-bg-layer-2,#fff);border-left:1px solid var(--moss-border);border-radius:8px 0 0 8px;box-shadow:-8px 0 28px rgba(0,0,0,.16);overflow:hidden}
.moss-drawer-narrow{width:100%;max-width:none;border-radius:0;border-left:0}
.moss-drawer-header{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:10px 10px 8px 12px;border-bottom:1px solid var(--moss-border);flex:0 0 auto;background:var(--dsw-alias-bg-layer-2,#fff)}
.moss-drawer-title-box{min-width:0}
.moss-drawer-id{font-size:11px;line-height:16px;color:var(--moss-caption);font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.moss-drawer-title{font-size:14px;font-weight:650;line-height:20px;overflow-wrap:anywhere}
.moss-drawer-close{display:inline-flex;align-items:center;justify-content:center;min-width:28px;min-height:28px;padding:2px 7px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--moss-secondary);font-size:12px;white-space:nowrap}
.moss-drawer-close:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 6%,transparent)}
.moss-drawer-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:4px 12px 12px}
.moss-action-bar{flex:0 0 auto;padding:7px 10px;border-top:1px solid var(--moss-border);background:var(--dsw-alias-bg-layer-2,#fff)}
.moss-detail-section{padding:9px 0;border-bottom:1px solid color-mix(in srgb,var(--moss-border) 75%,transparent)}
.moss-detail-section:last-child{border-bottom:0}
.moss-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.moss-section-title{margin:0 0 6px;font-size:12px;line-height:18px;font-weight:650;color:var(--moss-secondary)}
.moss-section-count{font-size:11px;color:var(--moss-caption)}
.moss-detail-core{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-detail-brief{margin-top:6px;font-size:12px;line-height:19px;color:var(--moss-secondary);overflow-wrap:anywhere}
.moss-detail-block-reason{margin-top:6px;padding:5px 7px;border-radius:5px;background:color-mix(in srgb,var(--moss-danger) 7%,var(--dsw-alias-bg-layer-2,#fff));color:var(--moss-danger);font-size:12px;overflow-wrap:anywhere}
.moss-detail-text,.moss-pre{margin:0;font-family:inherit;font-size:12px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}
.moss-pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
.moss-text-block{min-width:0}
.moss-text-block .is-collapsed{max-height:120px;overflow:hidden;mask-image:linear-gradient(to bottom,#000 72%,transparent)}
.moss-comment-list,.moss-attachment-list,.moss-ref-list,.moss-child-list,.moss-review-list,.moss-discussion-items{display:grid;gap:6px}
.moss-comment-row{padding:6px 8px;border:1px solid var(--moss-border);border-radius:6px;background:var(--moss-soft);min-width:0}
.moss-comment-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:3px;font-size:11px;color:var(--moss-secondary)}
.moss-comment-author{font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e)}
.moss-comment-composer{margin-top:8px;display:grid;gap:6px}
.moss-textarea,.moss-input{box-sizing:border-box;width:100%;min-width:0;padding:5px 7px;border:1px solid var(--moss-border);border-radius:5px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;line-height:19px}
.moss-textarea{resize:vertical;min-height:62px;max-height:260px}
.moss-page-note{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12px;line-height:18px;color:var(--moss-secondary)}
.moss-attachment-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:6px 8px;border:1px solid var(--moss-border);border-radius:6px;background:var(--moss-soft);min-width:0}
.moss-attachment-main{display:flex;flex-direction:column;gap:2px;min-width:0}
.moss-attachment-name{font-size:12px;font-weight:600;overflow-wrap:anywhere}
.moss-attachment-meta{font-size:11px;color:var(--moss-caption);overflow-wrap:anywhere}
.moss-tag-list{display:flex;gap:4px;flex-wrap:wrap;margin-top:2px}
.moss-tag{display:inline-flex;align-items:center;max-width:180px;height:20px;padding:0 6px;border-radius:999px;border:1px solid color-mix(in srgb,var(--moss-info) 28%,var(--moss-border));background:color-mix(in srgb,var(--moss-info) 8%,var(--dsw-alias-bg-layer-2,#fff));font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.moss-attachment-composer{display:flex;flex-direction:column;gap:5px;margin-top:8px;padding:7px;border:1px dashed var(--moss-border);border-radius:6px}
.moss-attachment-composer input[type=file]{max-width:100%;font-size:12px}
.moss-ref-row,.moss-child-row,.moss-review-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:5px 7px;border:1px solid var(--moss-border);border-radius:5px;background:var(--moss-soft);font-size:12px;text-align:left}
.moss-ref-path{flex:1 1 160px;min-width:0;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}
.moss-ref-kind{font-size:11px;color:var(--moss-secondary)}
.moss-child-row{width:100%}
.moss-child-title{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.moss-dialog-layer{align-items:center;justify-content:center;z-index:40}
.moss-dialog{position:relative;display:flex;flex-direction:column;width:min(460px,calc(100% - 24px));max-height:calc(100% - 24px);border:1px solid var(--moss-border);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);box-shadow:0 16px 40px rgba(0,0,0,.22);overflow:hidden}
.moss-dialog-header{display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border-bottom:1px solid var(--moss-border)}
.moss-dialog-title{margin:0;font-size:14px;line-height:20px;font-weight:650}
.moss-dialog-close{width:26px;height:26px;border:0;border-radius:5px;background:transparent}
.moss-dialog-body{padding:10px 12px;display:grid;gap:8px;overflow:auto;min-height:0}
.moss-dialog-actions{justify-content:flex-end;padding:9px 12px;border-top:1px solid var(--moss-border)}
.moss-field{display:grid;gap:3px;font-size:12px}
.moss-field-label{color:var(--moss-secondary)}
.moss-dialog-confirm{padding:7px 8px;border-radius:6px;border:1px solid color-mix(in srgb,var(--moss-danger) 28%,var(--moss-border));background:color-mix(in srgb,var(--moss-danger) 7%,var(--dsw-alias-bg-layer-2,#fff));color:var(--moss-danger);font-size:12px;line-height:19px}
.moss-discussion-layer{z-index:35}
.moss-discussion-panel{position:relative;display:flex;flex-direction:column;width:min(560px,100%);height:100%;background:var(--dsw-alias-bg-layer-2,#fff);border-left:1px solid var(--moss-border);box-shadow:-8px 0 28px rgba(0,0,0,.18);overflow:hidden}
.moss-discussion-summary{display:flex;gap:8px;flex-wrap:wrap;padding:8px 0;font-size:12px;color:var(--moss-secondary)}
.moss-discussion-title{margin:4px 0;font-size:14px;line-height:20px}
.moss-discussion-intro{margin-bottom:8px;font-size:12px;line-height:19px;color:var(--moss-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.moss-discussion-item{padding:8px;border:1px solid var(--moss-border);border-radius:7px;background:var(--moss-soft);display:grid;gap:5px}
.moss-discussion-item-title{font-weight:600;font-size:13px;line-height:19px}
.moss-discussion-item-context{font-size:12px;line-height:19px;color:var(--moss-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.moss-discussion-answer{font-size:12px;line-height:19px;color:color-mix(in srgb,var(--moss-success) 55%,var(--dsw-alias-label-primary,#1a1a2e));overflow-wrap:anywhere}
body[data-ds-dark-theme] .moss-panel{--moss-border:rgba(255,255,255,.12);--moss-soft:rgba(255,255,255,.045)}
body[data-ds-dark-theme] .moss-drawer,body[data-ds-dark-theme] .moss-dialog,body[data-ds-dark-theme] .moss-discussion-panel,body[data-ds-dark-theme] .moss-drawer-header{background:#232324}
body[data-ds-dark-theme] .moss-activity-menu{background:#28282a}
@media (max-width:899px){.moss-drawer{width:100%;max-width:none;border-left:0;border-radius:0}.moss-metrics{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:599px){.moss-row{grid-template-columns:minmax(0,1fr) auto}.moss-row-meta{grid-column:1/-1;justify-content:flex-start;padding-left:22px}.moss-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.moss-toolbar{align-items:flex-start}.moss-discussion-panel{width:100%;border-left:0}}
@media (pointer:coarse){.moss-button,.moss-row-caret,.moss-drawer-close,.moss-metric{min-height:44px}.moss-row{min-height:44px}.moss-link-button{min-height:36px}.moss-activity-option{min-height:44px}}
@media (prefers-reduced-motion:reduce){.moss-panel *{scroll-behavior:auto;transition:none!important;animation:none!important}}
`;

export const UI_STYLES = Object.freeze({ PANEL_CSS });

export const CONSOLE_CSS = `
.moss-leader-mode-options{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.moss-leader-mode-options .moss-button{min-width:84px;text-align:center;white-space:nowrap}
.moss-leader-mode-options .moss-button-primary{font-weight:600}
.moss-console-header{flex-wrap:wrap;row-gap:6px}
.moss-console-tabs{display:flex;align-items:center;gap:4px;flex:1 0 100%;flex-wrap:wrap}
.moss-console-tab{min-height:26px}
.moss-console-body{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:10px 12px 14px}
.moss-console-stack{display:grid;gap:10px;align-content:start}
.moss-console-card{border:1px solid var(--moss-border);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#fff);padding:10px 12px;display:grid;gap:8px;min-width:0}
.moss-console-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.moss-console-card-title{margin:0;font-size:13px;line-height:20px;font-weight:650}
.moss-console-card-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.moss-console-card-subtitle{font-size:12px;font-weight:600;line-height:18px;color:var(--moss-secondary)}
.moss-console-facts{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-console-card .moss-field{gap:4px}
.moss-config-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-config-form{display:grid;gap:10px}
.moss-config-field{border:1px solid var(--moss-border);border-radius:7px;padding:8px;background:var(--moss-soft);min-width:0}
.moss-config-field.is-dirty{border-color:color-mix(in srgb,var(--moss-info) 42%,var(--moss-border));background:color-mix(in srgb,var(--moss-info) 5%,var(--moss-soft))}
.moss-config-field.has-error{border-color:color-mix(in srgb,var(--moss-danger) 45%,var(--moss-border))}
.moss-config-label-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-config-label-row .moss-link-button{margin-left:auto}
.moss-config-error-links{display:inline-flex;gap:4px;flex-wrap:wrap;margin-left:6px}
.moss-code-input{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:18px}
.moss-short-input{max-width:220px}
.moss-model-grid{display:grid;gap:8px}
.moss-model-role{display:grid;gap:5px;padding:8px;border:1px solid var(--moss-border);border-radius:6px;background:var(--moss-soft);min-width:0}
.moss-model-role-name{font-weight:600;font-size:12px}
.moss-model-allowed{display:flex;flex-wrap:wrap;gap:6px}
.moss-model-check{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:18px}
.moss-runtime-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.moss-runtime-block{display:grid;gap:6px;padding:8px;border:1px solid var(--moss-border);border-radius:6px;background:var(--moss-soft);min-width:0}
.moss-runtime-readouts{display:grid;gap:4px;padding:7px 8px;border:1px solid var(--moss-border);border-radius:6px}
.moss-runtime-readout{display:flex;justify-content:space-between;gap:8px;font-size:12px;line-height:18px;flex-wrap:wrap}
.moss-runtime-readout-label{color:var(--moss-secondary)}
.moss-runtime-readout-value{font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.moss-role-list,.moss-session-list,.moss-ops-list,.moss-audit-list{display:grid;gap:6px}
.moss-role-row,.moss-session-row,.moss-ops-row,.moss-audit-row{display:flex;gap:8px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:7px 8px;border:1px solid var(--moss-border);border-radius:6px;background:var(--moss-soft);min-width:0}
.moss-role-main,.moss-ops-row-main,.moss-audit-row{flex:1 1 220px;min-width:0;display:grid;gap:4px}
.moss-role-name,.moss-ops-row-title{font-weight:600;font-size:12px;line-height:18px;overflow-wrap:anywhere;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-session-who,.moss-session-id,.moss-sha{overflow-wrap:anywhere}
.moss-session-id{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}
.moss-table-wrap{overflow:auto;border:1px solid var(--moss-border);border-radius:6px;max-height:280px}
.moss-table{width:100%;border-collapse:collapse;font-size:12px}
.moss-table th,.moss-table td{padding:5px 7px;border-bottom:1px solid color-mix(in srgb,var(--moss-border) 70%,transparent);text-align:left;vertical-align:top;overflow-wrap:anywhere}
.moss-table th{font-weight:600;color:var(--moss-secondary);background:var(--moss-soft);position:sticky;top:0}
.moss-table tr:last-child td{border-bottom:0}
.moss-member-name{font-weight:600}
.moss-role-permissions{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:5px;padding:6px;border:1px solid var(--moss-border);border-radius:6px}
.moss-ops-toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.moss-ops-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.moss-ops-row-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-ops-verify-result{flex:1 0 100%;display:grid;gap:4px;padding-top:5px;border-top:1px dashed var(--moss-border)}
.moss-ops-preview{display:grid;gap:6px}
.moss-inventory-counts{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:3px;margin-top:5px}
.moss-inventory-count{display:flex;justify-content:space-between;gap:8px;padding:3px 6px;border-radius:4px;background:var(--moss-soft);font-size:11px;line-height:16px;overflow-wrap:anywhere}
.moss-inventory-state-count{font-variant-numeric:tabular-nums;font-weight:600}
.moss-inventory-details summary{cursor:pointer;font-size:12px;line-height:20px;color:var(--moss-secondary)}
.moss-audit-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.moss-audit-row{display:grid;gap:4px}
.moss-console .moss-banner{border-radius:6px}
@media(max-width:720px){.moss-runtime-grid,.moss-ops-grid{grid-template-columns:minmax(0,1fr)}.moss-console-body{padding:8px}}
@media(pointer:coarse){.moss-console-tab,.moss-console .moss-button,.moss-console .moss-input,.moss-console .moss-textarea{min-height:44px}}
`;

export const CONSOLE_STYLES = Object.freeze({ CONSOLE_CSS });
