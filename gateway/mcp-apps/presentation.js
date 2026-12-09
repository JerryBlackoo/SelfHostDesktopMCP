// The gateway can serve only its own UI. Preserve auth metadata and visibility.
export function stripForwardedPresentation(value) {
  if (!value || typeof value !== 'object' || !value._meta || typeof value._meta !== 'object') return value;
  const meta = Object.fromEntries(Object.entries(value._meta).filter(([key]) => ![
    'ui', 'ui/resourceUri', 'openai/outputTemplate', 'openai/ui', 'openai/resultCanProduceWidget'
  ].includes(key) && !key.startsWith('openai/widget')));
  const ui = value._meta.ui;
  if (ui && typeof ui === 'object' && Array.isArray(ui.visibility)) meta.ui={ visibility:ui.visibility };
  const { _meta, ...safe } = value;
  return Object.keys(meta).length ? { ...safe, _meta:meta } : safe;
}
