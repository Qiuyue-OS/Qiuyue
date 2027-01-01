import { Choice } from '../choice.js';
import { useSection, useUnsavedChanges } from '../navigation.js';
import {
  api, Badge, Card, confirmAction, compactNumber, duration, EmptyState, failed, fullDate, html, Loading, money, number, PageHeader, percent, StatTile, Tabs, t, toast, useAsync, useEffect, useLayoutEffect, useRef, useState,
} from '../lib.js';
import { Icon } from '../icons.js';
import { UsageLink, planLabel } from '../chatgpt.js';
import { CHATGPT } from '../setup-models.js';
import { piProvider } from '../pi-providers.js';

const subscription = row => row.billingMode === 'subscription';
const chatGPT = row => subscription(row) && (row.provider === 'openai' || row.apiKeyEnv === CHATGPT);
const callsLabel = count => t(`${number(count)} ${count === 1 ? 'call' : 'calls'}`, `${number(count)} 次`);
// Match the server's purpose buckets. The groups identify the billing paths
// behind each bucket, but never replace its authoritative counts or amount.
const purposeOf = row => row.purpose === 'compaction' ? 'compaction'
  : row.owner === 'review' || row.purpose === 'review' ? 'review' : 'thought';
// Use one projection for attribution. Only modelGroups has both complete
// billing groups and their prices.
function planCoverage(rows, summary = false) {
  const plans = rows.filter(subscription);
  if (!plans.length) return null;
  const priced = plans.some(row => Number.isFinite(row.estimatedCost));
  const unpriced = plans.some(row => row.estimatedCost === null);
  const provider = plans[0].provider;
  const single = plans.every(row => row.provider === provider);
  const account = single && (piProvider(provider)?.label ?? (provider === 'openai' ? 'ChatGPT' : null));
  const usage = account ? t(`${account} plan usage`, `${account} 订阅额度`) : t('Subscription usage', '订阅额度');
  if (!priced) return unpriced
    ? t(`${usage} excluded from the estimate. API-equivalent rates unavailable.`, `${usage}缺少 API 等价估算，未计入金额。`)
    : t(`${usage} · Estimate breakdown unavailable`, `${usage} · 暂无分项估算`);
  const mixed = plans.length !== rows.length;
  const label = !mixed ? account ? planLabel(provider) : t('Subscriptions · API-equivalent estimate', '订阅额度 · API 等价估算') : summary
    ? t(`Combined estimates include ${account ? usage : 'subscription usage'} at equivalent API rates.`, `混合汇总含${usage}的 API 等价估算。`)
    : t(`Includes ${account ? usage : 'subscription usage'} at API-equivalent rates`, '含订阅额度的 API 等价估算');
  return unpriced ? label + t(' · Unpriced usage excluded', ' · 未计入缺价用量') : label;
}

function Billing({ row }) {
  return subscription(row) ? html`<span class="plan-estimate">${planLabel(row.provider)}</span>` : null;
}

const purposeName = purpose => ({
  thought: t('Primary thinking', '主思考'),
  review: t('Memory review', '记忆复盘'),
  compaction: t('Context compaction', '上下文压缩'),
})[purpose] ?? purpose;

const purposeTone = purpose => ({
  thought: 'info',
  review: 'accent',
  compaction: 'warn',
})[purpose] ?? '';

// Match the viewBox to CSS pixels so narrow columns keep readable type.
function useChartWidth(visible) {
  const ref = useRef(null);
  const [width, setWidth] = useState(320);
  useLayoutEffect(() => {
    const wrap = ref.current;
    if (!wrap) return;
    const measure = () => { if (wrap.clientWidth) setWidth(wrap.clientWidth); };
    measure();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [visible]);
  return [ref, width];
}

// Space five-character time/date labels evenly, including both endpoints.
function axisLabels(length, width) {
  const count = Math.min(length, Math.max(2, Math.floor(width / 52)));
  return new Set(Array.from({ length: count }, (_, i) => Math.round(i * (length - 1) / Math.max(1, count - 1))));
}

function TokenCostChart({ series, currency, hasCost }) {
  const [mode, setMode] = useState('tokens');
  const [hoverIdx, setHoverIdx] = useState(null);
  const showCost = mode === 'cost' && hasCost;
  const maxVal = Math.max(0, ...series.map(p => showCost ? (p.estimatedCost ?? 0) : p.totalTokens)) || 1;
  const visible = series.some(p => p.calls > 0);
  const [wrap, W] = useChartWidth(visible);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const values = ticks.map(ratio => showCost ? money(maxVal * ratio, currency) : compactNumber(maxVal * ratio));
  const padL = Math.max(48, ...values.map(value => 12 + 7.5 * value.length));
  const H = 224, padR = 22, padT = 18, padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const labels = axisLabels(series.length, plotW);
  const barSlot = series.length ? plotW / series.length : plotW;
  const barW = Math.max(4, Math.min(28, barSlot * 0.66));
  const active = series[hoverIdx] ?? series.findLast(point => point.calls);
  const move = event => {
    const index = series.indexOf(active);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: series.length - 1 }[event.key];
    if (next == null) return;
    event.preventDefault();
    setHoverIdx(Math.max(0, Math.min(next, series.length - 1)));
  };

  return html`<${Card} class="chart-card"
    title=${showCost ? t('Estimated cost trend', '估算费用趋势') : t('Token volume trend', 'Token 用量趋势')}
    actions=${html`<div class="segmented">
      <button type="button" class=${!showCost ? 'active' : ''} onClick=${() => setMode('tokens')}>${t('Tokens', 'Tokens')}</button>
      <button type="button" class=${showCost ? 'active' : ''} disabled=${!hasCost} title=${hasCost ? '' : t('Configure pricing rates to chart cost', '设置模型计费单价后可按费用绘图')} onClick=${() => setMode('cost')}>${t('Cost', '费用')}</button>
    </div>`}>
    ${!visible ? html`
      <${EmptyState} compact icon=${html`<${Icon} name="analytics" />`}
        title=${t('No recorded calls in this window', '当前时间窗内暂无调用记录')}
        description=${t('Switch to 7d / 30d or wait for model activity.', '切换到 7 天 / 30 天窗口，或等待模型调用产生数据。')} />` : html`
      <div class="svg-chart-wrap" ref=${wrap}>
        <svg viewBox=${`0 0 ${W} ${H}`} class="svg-chart" role="img" tabIndex="0" aria-describedby="usage-point"
          onKeyDown=${move} onBlur=${() => setHoverIdx(null)} aria-label=${showCost ? t('Estimated cost bar chart', '估算费用柱状图') : t('Token usage stacked bar chart', 'Token 堆叠柱状图')}>
          ${ticks.map((ratio, index) => {
            const y = padT + plotH * (1 - ratio);
            return html`<g key=${ratio}>
              <line x1=${padL} y1=${y} x2=${W - padR} y2=${y} class="chart-grid" />
              <text x=${padL - 8} y=${y + 4} text-anchor="end" class="chart-axis">${values[index]}</text>
            </g>`;
          })}
          ${series.map((point, idx) => {
            const xCenter = padL + idx * barSlot + barSlot / 2;
            const x = xCenter - barW / 2;
            const isHover = active === point;
            let bars;
            if (showCost) {
              const h = ((point.estimatedCost ?? 0) / maxVal) * plotH;
              bars = html`<rect x=${x} y=${padT + plotH - h} width=${barW} height=${Math.max(h, point.estimatedCost > 0 ? 2 : 0)} rx="3" class="bar-cost" />`;
            } else {
              const hCache = (point.cacheRead / maxVal) * plotH;
              const hInput = ((point.input + point.cacheWrite) / maxVal) * plotH;
              const hOut = (point.output / maxVal) * plotH;
              const yCache = padT + plotH - hCache;
              const yInput = yCache - hInput;
              const yOut = yInput - hOut;
              bars = html`<g>
                ${hCache > 0 ? html`<rect x=${x} y=${yCache} width=${barW} height=${hCache} class="bar-cache" />` : null}
                ${hInput > 0 ? html`<rect x=${x} y=${yInput} width=${barW} height=${hInput} class="bar-input" />` : null}
                ${hOut > 0 ? html`<rect x=${x} y=${yOut} width=${barW} height=${hOut} rx="2" class="bar-output" />` : null}
              </g>`;
            }
            return html`<g key=${point.bucket} class=${`chart-col ${isHover ? 'is-hover' : ''}`}
              onMouseEnter=${() => setHoverIdx(idx)} onMouseLeave=${() => setHoverIdx(null)}>
              <rect x=${padL + idx * barSlot} y=${padT} width=${barSlot} height=${plotH} class="chart-hit" />
              ${bars}
              ${labels.has(idx) ? html`<text x=${xCenter} y=${H - 10} text-anchor="middle" class="chart-axis">${point.label}</text>` : null}
              <title>${`${point.bucket}: ${callsLabel(point.calls)}, ${number(point.totalTokens)} tokens${point.estimatedCost != null ? `, ${money(point.estimatedCost, currency)}` : ''}`}</title>
            </g>`;
          })}
        </svg>
      </div>
      ${active ? html`<div id="usage-point" class="mono small muted" role="status">
        ${active.bucket} · ${callsLabel(active.calls)} · ${t('in', '入')} ${compactNumber(active.input)} · ${t('cache', '缓存')} ${compactNumber(active.cacheRead)} · ${t('out', '出')} ${compactNumber(active.output)}${hasCost ? ` · ${money(active.estimatedCost, currency)}` : ''}
      </div>` : null}
      ${!showCost ? html`<div class="chart-legend">
        <span><i class="swatch bar-cache"></i>${t('Cache read', '缓存命中读')}</span>
        <span><i class="swatch bar-input"></i>${t('Uncached input + write', '未缓存输入 + 写入')}</span>
        <span><i class="swatch bar-output"></i>${t('Output', '输出')}</span>
      </div>` : null}
    `}
  <//>`;
}

function CacheHitChart({ series, cacheHealth }) {
  const [hoverIdx, setHoverIdx] = useState(null);
  const [wrap, W] = useChartWidth(series.some(p => p.cacheHitRate != null));
  const H = 224, padL = 48, padR = 22, padT = 18, padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const labels = axisLabels(series.length, plotW);
  const slot = series.length > 1 ? plotW / (series.length - 1) : plotW;

  const points = series.map((item, idx) => ({
    ...item,
    idx,
    x: series.length > 1 ? padL + idx * slot : padL + plotW / 2,
    y: item.cacheHitRate != null ? padT + plotH * (1 - item.cacheHitRate) : null,
  }));
  const measured = points.filter(p => p.y !== null);
  const polyline = measured.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const area = measured.length >= 2
    ? `M ${measured[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} `
      + measured.map(p => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
      + ` L ${measured.at(-1).x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
    : '';
  const active = hoverIdx != null ? points[hoverIdx] : null;

  return html`<${Card} class="chart-card"
    title=${t('Cache-hit rate trend', '提示词缓存命中率趋势')}
    subtitle=${active && active.cacheHitRate != null
      ? html`<span class="mono">${active.bucket} · ${percent(active.cacheHitRate)} (${compactNumber(active.cacheRead)} / ${compactNumber(active.input + active.cacheRead + active.cacheWrite)})</span>`
      : t('Ratio of cache-read tokens to total prompt input tokens.', '缓存读取 token 占总提示词输入的比例。')}
    actions=${cacheHealth?.dropWarning
      ? html`<${Badge} kind="warn">${t('Drop detected', '命中率下降')}<//>`
      : cacheHealth?.overallRate != null
        ? html`<${Badge} kind=${cacheHealth.overallRate >= 0.5 ? 'ok' : 'info'}>${percent(cacheHealth.overallRate)}<//>`
        : null}>
    ${!measured.length ? html`
      <${EmptyState} compact icon=${html`<${Icon} name="pulse" />`}
        title=${t('No cache metrics yet', '暂无缓存命中数据')}
        description=${t('Appears once requests report input and cache-read token usage.', '当模型返回包含输入与缓存用量的请求后将在此绘制曲线。')} />` : html`
      <div class="svg-chart-wrap" ref=${wrap}>
        <svg viewBox=${`0 0 ${W} ${H}`} class="svg-chart" role="img" aria-label=${t('Cache hit rate line chart', '缓存命中率折线图')}>
          <rect x=${padL} y=${padT + plotH * 0.75} width=${plotW} height=${plotH * 0.25} class="chart-warn-zone" />
          ${[0, 0.25, 0.5, 0.75, 1].map(ratio => {
            const y = padT + plotH * (1 - ratio);
            return html`<g key=${ratio}>
              <line x1=${padL} y1=${y} x2=${W - padR} y2=${y} class=${ratio === 0.5 ? 'chart-grid dashed' : 'chart-grid'} />
              <text x=${padL - 8} y=${y + 4} text-anchor="end" class="chart-axis">${Math.round(ratio * 100)}%</text>
            </g>`;
          })}
          ${area ? html`<path d=${area} class="chart-area" />` : null}
          ${measured.length >= 2 ? html`<polyline points=${polyline} class="chart-line" />` : null}
          ${points.map(p => html`<g key=${p.bucket} onMouseEnter=${() => setHoverIdx(p.idx)} onMouseLeave=${() => setHoverIdx(null)}>
            <rect x=${p.x - Math.max(8, slot / 2)} y=${padT} width=${Math.max(16, slot)} height=${plotH} class="chart-hit" />
            ${p.y !== null ? html`<circle cx=${p.x} cy=${p.y} r=${hoverIdx === p.idx ? 5.5 : 3.5}
              class=${`chart-dot ${p.cacheHitRate < 0.25 ? 'bad' : p.cacheHitRate < 0.55 ? 'warn' : 'ok'}`} />` : null}
            ${labels.has(p.idx) ? html`<text x=${p.x} y=${H - 10} text-anchor="middle" class="chart-axis">${p.label}</text>` : null}
            ${p.y !== null ? html`<title>${`${p.bucket}: ${percent(p.cacheHitRate)} (${number(p.cacheRead)} cache read)`}</title>` : null}
          </g>`)}
        </svg>
      </div>
      <div class="chart-legend">
        <span><i class="swatch dot-ok"></i>${t('Healthy (≥55%)', '良好（≥55%）')}</span>
        <span><i class="swatch dot-warn"></i>${t('Moderate (25–55%)', '一般（25–55%）')}</span>
        <span><i class="swatch dot-bad"></i>${t('Low (<25%)', '偏低（<25%）')}</span>
      </div>
    `}
  <//>`;
}

function priceSource(quote) {
  return quote.source === 'provider' ? t('Provider', '供应商报价') : t('OpenRouter estimate', 'OpenRouter 参考价');
}

function lookupError(error) {
  if (error === 'unavailable') return t('Catalog unavailable. Try again later.', '暂时无法读取价格目录，请稍后重试。');
  if (error === 'ambiguous') return t('Multiple matches. Use the full model ID.', '匹配到多个模型，请填写完整模型 ID。');
  return t('No matching rate. Check the model ID or enter rates manually.', '未找到单价，请核对模型 ID 或手动填写。');
}

function PricingEditor({ pricingState, observedModels, onSaved }) {
  const [draft, setDraft] = useState(null);
  const [newKey, setNewKey] = useState('');
  const [busy, setBusy] = useState('');
  const [quotes, setQuotes] = useState({});
  const [failures, setFailures] = useState([]);

  useEffect(() => {
    if (pricingState.data) setDraft(structuredClone(pricingState.data));
  }, [pricingState.data]);

  const dirty = Boolean(draft && JSON.stringify(draft) !== JSON.stringify(pricingState.data));
  useUnsavedChanges(dirty);

  if (!draft) return html`<${Loading} state=${pricingState} />`;

  const keys = Object.keys(draft.models).sort();
  const missingObserved = observedModels.filter(key =>
    !Object.hasOwn(draft.models, key) && !Object.hasOwn(draft.models, key.slice(key.indexOf('/') + 1)));
  const usd = draft.currency === 'USD';
  const fields = [
    ['input', t('Input / 1M', '未缓存输入 / 1M')],
    ['cacheRead', t('Cache read / 1M', '缓存读 / 1M')],
    ['cacheWrite', t('Cache write / 1M', '缓存写 / 1M')],
    ['output', t('Output / 1M', '输出 / 1M')],
  ];

  const changeCurrency = async event => {
    const select = event.currentTarget;
    const currency = select.value;
    if (keys.length && !await confirmAction(t('Changing currency does not convert the amounts. Continue?', '切换币种不会换算已有单价，确定继续吗？'))) {
      select.value = draft.currency;
      return;
    }
    setDraft({ ...draft, currency });
    setQuotes({});
    setFailures([]);
  };

  const lookup = async models => {
    setBusy('lookup');
    setFailures([]);
    try {
      const { results } = await api('/api/pricing/lookup', { method: 'POST', body: { models } });
      const next = { ...draft.models };
      const sources = { ...quotes };
      for (const result of results) {
        const { key, rate } = result;
        if (!rate) continue;
        const row = Object.hasOwn(draft.models, key) && draft.models[key];
        const previous = row && (Object.hasOwn(pricingState.data.models, key) || Object.values(row).some(Boolean)) ? row : undefined;
        const updated = {
          input: rate.input,
          cacheRead: rate.cacheRead ?? 0,
          cacheWrite: rate.cacheWrite ?? 0,
          output: rate.output,
        };
        if (previous && fields.some(([field]) => updated[field] !== previous[field])) {
          const preview = field => updated[field] + (rate[field] == null ? t(' (unlisted)', '（未单列）') : '');
          const prompt = t(
            `Replace rates for ${key} with ${priceSource(result)}?\nInput ${updated.input} · Cache read ${preview('cacheRead')} · Cache write ${preview('cacheWrite')} · Output ${updated.output} (USD / 1M)`,
            `用${priceSource(result)}替换 ${key} 的单价？\n输入 ${updated.input} · 缓存读 ${preview('cacheRead')} · 缓存写 ${preview('cacheWrite')} · 输出 ${updated.output}（USD / 百万 tokens）`);
          if (!await confirmAction(prompt)) continue;
        }
        next[key] = updated;
        sources[key] = result;
        if (key === newKey.trim()) setNewKey('');
      }
      setDraft({ ...draft, models: next });
      setQuotes(sources);
      setFailures(results.filter(item => item.error));
    } catch (error) { failed(error); }
    finally { setBusy(''); }
  };

  const setRate = (modelKey, field, raw) => {
    const val = raw === '' ? 0 : Number(raw);
    if (quotes[modelKey]) setQuotes({ ...quotes, [modelKey]: undefined });
    setDraft(prev => ({
      ...prev,
      models: {
        ...prev.models,
        [modelKey]: { ...prev.models[modelKey], [field]: Number.isFinite(val) ? val : 0 },
      },
    }));
  };

  const addModel = key => {
    const clean = key.trim();
    if (!clean) return;
    if (clean in draft.models) { toast(t('Model already listed.', '该模型已在列表中。')); return; }
    setFailures(failures.filter(item => item.key !== clean));
    setDraft(prev => ({
      ...prev,
      models: { ...prev.models, [clean]: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
    }));
    setNewKey('');
  };

  const removeModel = key => {
    setQuotes({ ...quotes, [key]: undefined });
    setFailures(failures.filter(item => item.key !== key));
    setDraft(prev => {
      const next = { ...prev.models };
      delete next[key];
      return { ...prev, models: next };
    });
  };

  const save = async () => {
    setBusy('save');
    try {
      const saved = await api('/api/pricing', { method: 'PUT', body: draft });
      pricingState.set(saved);
      toast(t('Pricing rates saved.', '计费单价已保存。'), 'ok');
      onSaved?.();
    } catch (error) { failed(error); }
    finally { setBusy(''); }
  };


  return html`<div class="stack">
    <${Card} title=${t('Per-1M token pricing rates', '模型计费单价（每百万 tokens）')}
      subtitle=${t('Estimates use local rates. Automatic lookup checks provider or OpenRouter catalogs.', '按本地单价估算费用。自动获取会查询供应商或 OpenRouter 的价格目录。')}
      actions=${html`
        <${Choice} mode="segments" aria-label=${t('Currency', '币种')} disabled=${!!busy} value=${draft.currency} onChange=${changeCurrency}>
          ${['USD', 'CNY', 'EUR', 'GBP'].map(c => html`<option key=${c} value=${c}>${c}</option>`)}
        <//>
        <button class="primary" disabled=${!!busy || !dirty} onClick=${save}>${busy === 'save' ? t('Saving…', '保存中…') : t('Save rates', '保存单价')}</button>`}>

      ${!usd ? html`<div class="note warn pricing-note">${t('Automatic lookup requires USD. Other currencies use manual rates.', '自动获取仅支持 USD，其他币种请手动填写。')}</div>` : null}

      ${missingObserved.length ? html`<div class="note pricing-note">
        <div class="row between wrap">
          <div class="row wrap">
            <span class="small">${t('Models seen in usage without rates:', '用量中出现但尚未设置单价的模型：')}</span>
            ${missingObserved.map(key => html`<button key=${key} type="button" class="ghost tiny mono" disabled=${!!busy} onClick=${() => addModel(key)}>+ ${key}</button>`)}
          </div>
          <button type="button" disabled=${!!busy || !usd} onClick=${() => lookup(missingObserved)}>${t('Fill missing rates', '自动补齐单价')}</button>
        </div>
      </div>` : null}

      ${busy === 'lookup' ? html`<p class="muted small" role="status">${t('Looking up rates…', '正在获取单价…')}</p>` : null}
      ${failures.length ? html`<div class="note warn pricing-note" role="status">
        ${failures.map(item => html`<div key=${item.key}><strong class="mono">${item.key}</strong> · ${lookupError(item.error)}</div>`)}
      </div>` : null}

      ${keys.length ? html`<div class="table-wrap usage-table" role="region" tabindex="0" aria-label=${t('Model pricing rates', '模型计费单价')}><table class="table small pricing-rates">
        <thead><tr>
          <th>${t('Provider / model', '供应商 / 模型')}</th>
          ${fields.map(([field, label]) => html`<th key=${field}>${label}</th>`)}
          <th></th>
        </tr></thead>
        <tbody>${keys.map(key => {
          const rate = draft.models[key];
          const quote = Object.hasOwn(quotes, key) && quotes[key];
          return html`<tr key=${key}>
            <td><strong class="mono">${key}</strong>
              ${quote ? html`<div class="row wrap small muted price-source">
                <${Badge} kind=${quote.source === 'provider' ? 'ok' : 'info'}>${priceSource(quote)}<//>
                ${quote.source === 'openrouter' ? html`<span class="mono">${quote.modelId}</span>` : null}
              </div>` : null}
            </td>
            ${fields.map(([field, label]) => html`<td key=${field} data-label=${label}>
              <input type="number" aria-label=${key + ' · ' + label} min="0" step="0.000001" class="price-input mono" disabled=${!!busy} value=${rate[field]} onInput=${event => setRate(key, field, event.currentTarget.value)} />
              ${quote && quote.rate[field] == null ? html`<div class="muted small">${t('Unlisted, defaults to 0', '未单列，默认 0')}</div>` : null}
            </td>`)}
            <td class="nowrap">
              <button type="button" class="ghost tiny" disabled=${!!busy || !usd} onClick=${() => lookup([key])}>${t('Fetch rate', '获取单价')}</button>
              <button type="button" class="ghost tiny danger" disabled=${!!busy} onClick=${() => removeModel(key)}>${t('Remove', '删除')}</button>
            </td>
          </tr>`;
        })}</tbody>
      </table></div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="analytics" />`}
        title=${t('No model pricing configured', '尚未配置模型单价')}
        description=${t('Enter a model name or provider/model below to fetch a quote or enter rates manually.', '在下方输入模型名或「供应商/模型」，即可自动获取或手动填写单价。')} />`}

      <form class="row wrap pricing-add" onSubmit=${event => { event.preventDefault(); addModel(newKey); }}>
        <input class="mono" aria-label=${t('Model ID or provider/model', '模型 ID 或供应商/模型')} disabled=${!!busy} maxlength="200" value=${newKey} placeholder="deepseek/deepseek-v4.1-flash" onInput=${event => setNewKey(event.currentTarget.value)} spellcheck="false" />
        <button type="button" disabled=${!!busy || !usd || !newKey.trim()} onClick=${() => lookup([newKey.trim()])}>${t('Fetch rate', '获取单价')}</button>
        <button type="submit" disabled=${!!busy || !newKey.trim()}>${t('Add manually', '手动添加')}</button>
      </form>
    <//>
  </div>`;
}

export function AnalyticsPage({ subtab, detail, overview } = {}) {
  const [tab, select] = useSection('analytics', subtab, ['trends', 'pricing']);
  const [win, setWin] = useSection('analytics/' + tab, detail, ['7d', 'today', '24h', '30d']);
  // Pricing suggests the models observed in the same window as the chart.
  const setTab = next => {
    if (subtab == null || win === '7d') select(next);
    else location.hash = `#/analytics/${next}/${win}`;
  };
  const usage = useAsync(signal => api(`/api/model-usage?window=${win}`, { signal }), [win]);
  const pricing = useAsync(() => api('/api/pricing'));

  const data = usage.data;
  const modelGroups = data?.modelGroups ?? [];
  const billingRows = modelGroups.length ? modelGroups : data?.topRequests ?? [];
  const coverage = planCoverage(billingRows, true);
  const withPlan = Boolean(coverage);
  const activeChatGPT = overview?.context?.models?.uses?.some(chatGPT) || overview?.status?.billingMode === 'subscription'
    && (overview.onboarding?.modelKeyEnv === CHATGPT || overview.status.provider === 'openai' || overview.status.model?.startsWith('openai/'));
  const mixed = withPlan && billingRows.some(row => !subscription(row));
  const observedModels = [...new Set(modelGroups.map(g => `${g.provider}/${g.model}`))];
  const modelColumns = [
    t('Purpose / model', '用途 / 模型'), t('Attempts', '调用'), t('Uncached input', '未缓存输入'), t('Cache read / write', '缓存读 / 写'),
    t('Output', '输出'), t('Cache hit', '缓存命中'), t('Est. cost', '估算费用'),
  ];
  const requestColumns = [
    t('Time', '时间'), t('Purpose', '用途'), t('Model', '模型'), t('Total tokens', '总 Tokens'),
    t('In / Cache / Out', '入 / 缓存 / 出'), t('Cache hit', '命中率'), t('Latency', '耗时'), t('Est. cost', '估算费用'),
  ];
  const totalPurposeTokens = Math.max(1, ...(data?.byPurpose ?? []).map(p => p.totalTokens));

  return html`
    <${PageHeader} title=${t('Usage & cost', '用量与费用')}>
      <div class="segmented wrap" role="group" aria-label=${t('Time window', '时间范围')}>
        ${[['today', t('Today', '今天')], ['24h', t('24 hours', '24 小时')], ['7d', t('7 days', '7 天')], ['30d', t('30 days', '30 天')]].map(([id, label]) => html`
          <button type="button" class=${win === id ? 'active' : ''} aria-pressed=${win === id} onClick=${() => setWin(id)}>${label}</button>`)}
      </div>
      ${!withPlan && activeChatGPT ? html`<${UsageLink} />` : null}
      <button class="ghost" disabled=${usage.loading} onClick=${usage.reload}>${t('Refresh', '刷新')}</button>
    <//>

    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['trends', t('Usage & cache trends', '趋势与明细')],
      ['pricing', t('Pricing rates', '计费单价'), Object.keys(pricing.data?.models ?? {}).length],
    ]} />

    <div hidden=${tab !== 'pricing'}><${PricingEditor} pricingState=${pricing} observedModels=${observedModels} onSaved=${usage.reload} /></div>

    ${tab === 'trends' ? !data || usage.loading ? html`<${Loading} state=${usage} />`
      : data.total === 0 ? html`<${Card}><${EmptyState} icon=${html`<${Icon} name="analytics" />`}
        title=${t('No model calls in this period', '这段时间暂无模型调用')}
        description=${t('Choose another period or set prices to estimate costs for future requests.', '可以切换时间范围，或先设置模型单价，方便后续估算费用。')}
        action=${html`<button onClick=${() => setTab('pricing')}>${t('Set rates', '配置单价')}</button>`} /><//>`
      : html`
      ${data.cacheHealth?.dropWarning ? html`<div class="note warn alert-banner">
        <${Icon} name="alert" />
        <div>
          <strong>${data.cacheHealth.reason === 'drop'
            ? t('Prompt cache-hit rate dropped noticeably in the second half of this window.', '提示词缓存命中率在本周期后半段明显下滑。')
            : t('Prompt cache-hit rate is unusually low (< 25%).', '提示词缓存命中率偏低（低于 25%）。')}</strong>
          <div class="small muted">${data.cacheHealth.baselineRate != null && data.cacheHealth.recentRate != null
            ? t(`Cache hit dropped from ${percent(data.cacheHealth.baselineRate)} to ${percent(data.cacheHealth.recentRate)}. Check gateway caching if this persists.`,
              `缓存命中率从 ${percent(data.cacheHealth.baselineRate)} 降至 ${percent(data.cacheHealth.recentRate)}。若持续偏低，请检查网关缓存设置。`)
            : t('Check prompt caching settings on your model gateway.', '请检查模型网关的提示词缓存设置。')}</div>
        </div>
      </div>` : null}

      ${withPlan ? html`<div class="row between wrap plan-summary">
        <strong>${coverage}</strong>
        ${billingRows.some(chatGPT) ? html`<${UsageLink} />` : null}
      </div>` : null}
      <div class="stats">
        <${StatTile} label=${t('Total tokens', '总 Token 用量')} value=${compactNumber(data.totals.totalTokens)}
          sub=${t(`In ${compactNumber(data.totals.input)} · Cache ${compactNumber(data.totals.cacheRead)} · Out ${compactNumber(data.totals.output)}`, `入 ${compactNumber(data.totals.input)} · 缓存 ${compactNumber(data.totals.cacheRead)} · 出 ${compactNumber(data.totals.output)}`)} />
        <${StatTile} label=${mixed && data.cost?.unpricedCalls ? t('Priced subtotal', '已计价小计')
          : mixed ? t('Combined estimate', '合计估算') : withPlan ? t('API-equivalent estimate', 'API 等价估算') : t('Estimated cost', '估算费用')}
          kind=${data.cost ? 'info' : ''}
          value=${data.cost ? money(data.cost.total, data.cost.currency) : '—'}
          badge=${!data.cost || data.cost.unpricedCalls ? html`<button class="link small" onClick=${() => setTab('pricing')}>${t('Set rates', '配置单价')}</button>` : html`<${Badge}>${data.cost.currency}<//>`}
          sub=${data.cost
            ? t(`${data.cost.coveredCalls} priced ${data.cost.coveredCalls === 1 ? 'call' : 'calls'}${data.cost.unpricedCalls ? ` · ${data.cost.unpricedCalls} unpriced` : ''}`, `已估算 ${data.cost.coveredCalls} 次${data.cost.unpricedCalls ? ` · ${data.cost.unpricedCalls} 次无单价` : ''}`)
            : t('Set rates per million tokens for estimates', '设置每百万 token 单价以估算费用')} />
        <${StatTile} label=${t('Cache-hit rate', '缓存命中率')}
          kind=${data.cacheHealth.dropWarning ? 'warn' : data.cacheHealth.overallRate >= 0.55 ? 'ok' : ''}
          value=${percent(data.cacheHealth.overallRate)}
          meter=${data.cacheHealth.overallRate ?? 0}
          sub=${data.cacheHealth.delta != null
            ? t(`Trend: ${data.cacheHealth.delta >= 0 ? '+' : ''}${(data.cacheHealth.delta * 100).toFixed(1)} pp vs earlier half`, `趋势：较前期 ${data.cacheHealth.delta >= 0 ? '+' : ''}${(data.cacheHealth.delta * 100).toFixed(1)} pp`)
            : t(`${compactNumber(data.totals.cacheRead)} tokens served from cache`, `命中缓存 ${compactNumber(data.totals.cacheRead)} tokens`)} />
        <${StatTile} label=${t('Model attempts', '模型调用次数')} value=${number(data.total)}
          kind=${data.totals.errors > 0 ? 'warn' : ''}
          sub=${t(`${data.totals.success} ok · ${data.totals.errors} err · ${data.totals.aborted} aborted`, `成功 ${data.totals.success} · 错误 ${data.totals.errors} · 中止 ${data.totals.aborted}`)} />
      </div>

      <div class="grid2">
        <${TokenCostChart} series=${data.series} currency=${data.currency} hasCost=${Boolean(data.cost)} />
        <${CacheHitChart} series=${data.series} cacheHealth=${data.cacheHealth} />
      </div>

      <${Card} title=${t('Breakdown by purpose', '按用途分布')} subtitle=${t('Separate primary thinking, background memory review, and working-context compaction.', '区分主思考、后台记忆复盘与上下文压缩的资源占用。')}>
        <div class="purpose-grid">
          ${data.byPurpose.map(item => {
            const share = data.totals.totalTokens ? item.totalTokens / data.totals.totalTokens : 0;
            const purposeCoverage = planCoverage(modelGroups.filter(row => purposeOf(row) === item.purpose));
            return html`<div key=${item.purpose} class="purpose-tile">
              <div class="row between wrap">
                <${Badge} kind=${purposeTone(item.purpose)}>${purposeName(item.purpose)}<//>
                <span class="mono small muted">${percent(share, 0)} ${t('of tokens', '占比')}</span>
              </div>
              <div class="purpose-value mono">${compactNumber(item.totalTokens)} <small class="muted">tokens</small></div>
              <div class="meter"><span style=${`width:${Math.round((item.totalTokens / totalPurposeTokens) * 100)}%`}></span></div>
              <div class="row between small muted mono">
                <span>${callsLabel(item.calls)}</span>
                <span>${t('Cache', '缓存')} ${percent(item.cacheHitRate)}</span>
                <span>${item.estimatedCost != null ? money(item.estimatedCost, data.currency) : '—'}</span>
              </div>
              ${purposeCoverage ? html`<span class="plan-estimate">${purposeCoverage}</span>` : null}
            </div>`;
          })}
        </div>
      <//>

      <${Card} title=${t('Breakdown by model & purpose', '按模型与用途汇总')}>
        ${modelGroups.length ? html`<div class=${withPlan ? 'table-wrap usage-table plan-usage' : 'table-wrap usage-table'} role="region" tabindex="0" aria-label=${t('Breakdown by model & purpose', '按模型与用途汇总')}><table class="table small">
          <thead><tr>${modelColumns.map(label => html`<th>${label}</th>`)}</tr></thead>
          <tbody>${modelGroups.map(row => html`<tr>
            <td data-label=${modelColumns[0]}><strong>${purposeName(purposeOf(row))}</strong><div class="mono muted model-name">${row.provider}/${row.model}</div><${Billing} row=${row} /></td>
            <td data-label=${modelColumns[1]} class="mono nowrap">${number(row.calls)}<div class="muted">${row.errors ? t(`${row.errors} ${row.errors === 1 ? 'error' : 'errors'}`, `${row.errors} 次错误`) : t(`${row.success} ok`, `${row.success} 次成功`)}</div></td>
            <td data-label=${modelColumns[2]} class="mono nowrap">${row.measuredCalls ? number(row.input) : '—'}</td>
            <td data-label=${modelColumns[3]} class="mono nowrap">${row.measuredCalls ? `${number(row.cacheRead)} / ${number(row.cacheWrite)}` : '—'}</td>
            <td data-label=${modelColumns[4]} class="mono nowrap">${row.measuredCalls ? number(row.output) : '—'}${row.reasoning !== null ? html`<div class="muted">${t('reasoning', '推理')}: ${number(row.reasoning)}</div>` : null}</td>
            <td data-label=${modelColumns[5]} class="mono nowrap">${percent(row.cacheHitRate)}</td>
            <td data-label=${modelColumns[6]} class="mono nowrap">${row.estimatedCost != null ? money(row.estimatedCost, data.currency) : subscription(row) ? '—' : t('Unpriced', '未计价')}</td>
          </tr>`)}</tbody>
        </table></div>` : html`<p class="muted small">${t('No classified model attempts in this time window.', '当前时间窗内尚无按用途记录的模型请求。')}</p>`}
      <//>

      <${Card} title=${t('Heaviest thoughts & requests', '高开销调用排行')} subtitle=${t('Top 15 requests in this window ranked by estimated cost or total tokens.', '按估算费用或总 token 数排列的前 15 次请求。')}>
        ${data.topRequests.length ? html`<div class=${withPlan ? 'table-wrap usage-table plan-usage' : 'table-wrap usage-table'} role="region" tabindex="0" aria-label=${t('Heaviest thoughts & requests', '高开销调用排行')}><table class="table small">
          <thead><tr>${requestColumns.map(label => html`<th>${label}</th>`)}</tr></thead>
          <tbody>${data.topRequests.map(req => html`<tr key=${req.callId}>
            <td data-label=${requestColumns[0]} class="mono nowrap">${fullDate(req.at)}</td>
            <td data-label=${requestColumns[1]} class="nowrap"><${Badge} kind=${purposeTone(req.purpose)}>${purposeName(req.purpose)}<//></td>
            <td data-label=${requestColumns[2]} class="mono model-name">${req.provider}/${req.model}<${Billing} row=${req} /></td>
            <td data-label=${requestColumns[3]} class="mono nowrap"><strong>${number(req.totalTokens)}</strong></td>
            <td data-label=${requestColumns[4]} class="mono muted nowrap">${compactNumber(req.input)} / ${compactNumber(req.cacheRead)} / ${compactNumber(req.output)}</td>
            <td data-label=${requestColumns[5]} class="mono nowrap">${percent(req.cacheHitRate)}</td>
            <td data-label=${requestColumns[6]} class="mono muted nowrap">${req.durationMs != null ? duration(req.durationMs) : '—'}</td>
            <td data-label=${requestColumns[7]} class="mono nowrap">${req.estimatedCost != null ? money(req.estimatedCost, data.currency) : '—'}</td>
          </tr>`)}</tbody>
        </table></div>` : html`<p class="muted small">${t('No measured requests yet.', '还没有记录到带 token 用量的请求。')}</p>`}
      <//>
    ` : null}
  `;
}
