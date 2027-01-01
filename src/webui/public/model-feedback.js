import { getLang, html, money, t, time } from './lib.js';
import { TechnicalDetails } from './technical-details.js';
import { Estimate, UsageLink } from './chatgpt.js';
import { piProvider } from './pi-providers.js';

export function ModelCheck({ result }) {
  const vision = result.vision ?? (result.visionProbed ? 'accepted' : 'untested');
  const ms = result.latencyMs ?? result.ms;
  const features = [
    t('Connected', '连接成功'),
    Number.isFinite(ms) && t(`${ms} ms`, `${ms} 毫秒`),
    vision === 'accepted' ? t('Image accepted', '已接受图片') : t('Vision untested', '看图未测试'),
    result.toolCalling === 'verified' ? t('Tool calling verified', '工具调用已验证')
      : result.toolCalling === 'unconfirmed' ? t('Tool calling unconfirmed', '工具调用未确认')
        : t('Tool calling untested', '工具调用未测试'),
  ];
  return html`<div role="status" class="note ok wizard-progress model-check">
    ${features.filter(Boolean).join(' · ')}
    <div>${result.billingMode === 'subscription'
      ? result.estimatedCost != null ? html`<${Estimate} result=${result} />` : piProvider(result.provider)?.label ?? t('ChatGPT plan', 'ChatGPT 订阅额度')
      : result.estimatedCost != null ? t('API estimate', 'API 预估') + ' ' + money(result.estimatedCost, result.currency)
        : t('API · No cost estimate', 'API · 暂无费用估算')}</div>
  </div>`;
}

export function ModelIssue({ issue, desktop, onFix, onNavigate, recordGroup }) {
  const plan = issue.billingMode === 'subscription';
  const pi = plan && piProvider(issue.provider);
  const account = pi?.label ?? 'ChatGPT';
  const category = issue.quotaExceeded || issue.source === 'chatgpt_unavailable' && issue.retryAt
    ? 'quota_or_rate_limit' : issue.category ?? issue.errorCategory;
  const model = { review: 'review', compaction: 'compaction', recall: 'embedding' }[issue.target] ?? 'main';
  let hint = issue.hint?.[getLang()] || t('Check the model settings.', '请检查模型设置。');
  let link = '#/models/' + model;
  let label = t('Check model', '检查模型');
  let fix = 'model';
  if (issue.status === 409) {
    hint = t('The saved settings changed. Reload the page and check the endpoint and credential.',
      '已保存的设置有变动，请重新加载页面并核对接口与凭据。');
    link = '#/models/credentials';
    label = t('Review credentials', '查看凭据');
    fix = null;
  } else if (category === 'server_error' || issue.target === 'service' || issue.target === 'runtime'
    || (category !== 'auth' && ['rerank', 'search_rerank', 'describe'].includes(issue.stage))) {
    link = '#/overview/logs';
    label = t('View logs', '查看日志');
    fix = null;
  } else if (category === 'auth') {
    fix = 'auth';
    if (plan) {
      if (!recordGroup) hint = t(`Check your ${account} sign-in and model access.`, `请检查 ${account} 登录状态和模型权限。`);
      label = t('Check sign-in', '检查登录');
    } else {
      link = '#/models/credentials';
      label = t('Check key', '检查密钥');
    }
  } else if (category === 'quota_or_rate_limit') {
    if (plan && !recordGroup) hint = issue.quotaExceeded
      ? t(`${account} plan limit reached.`, `已达到 ${account} 订阅限额。`)
      : t(`${account} requests are temporarily limited.`, `${account} 请求暂时受限。`);
    link = '#/analytics';
    label = t('View usage', '查看用量');
    fix = null;
  } else if (category === 'network' && desktop && !issue.requestTimedOut) {
    link = '#/config/desktop';
    label = t('Check proxy', '检查代理');
    fix = 'proxy';
  }
  const summary = html`<span>${hint}${issue.retryAt > Date.now()
    ? ' ' + t(`Try again after ${time(issue.retryAt)}.`, `可在 ${time(issue.retryAt)} 后重试。`) : ''}
    ${recordGroup && issue.at ? html`<span class="issue-time muted small">${time(issue.at)}${Number.isFinite(issue.latencyMs)
      ? ' · ' + t(`${issue.latencyMs} ms`, `${issue.latencyMs} 毫秒`) : ''}</span>` : null}</span>`;
  return html`<div class="model-issue">
    <div class="row wrap">${recordGroup && issue.safeDetail
      ? html`<${TechnicalDetails} group=${recordGroup} summary=${summary} fields=${[]}><div class="mono">${issue.safeDetail}</div><//>`
      : summary}
      ${plan && !pi && category === 'quota_or_rate_limit' ? html`<${UsageLink} />`
        : fix && onFix ? html`<button type="button" class="link small" onClick=${() => onFix(fix)}>${label}</button>`
          : html`<a href=${link} onClick=${onNavigate && (event => { event.preventDefault(); onNavigate(link); })}>${label}</a>`}
    </div>
    ${!recordGroup && issue.safeDetail ? html`<${TechnicalDetails} fields=${[]}><div class="mono">${issue.safeDetail}</div><//>` : null}
  </div>`;
}

export function ModelResult({ result, ...props }) {
  if (!result || result.running) return null;
  if (result.category) return html`<div role="alert" class="note error"><${ModelIssue} issue=${result} ...${props} /></div>`;
  if (result.error) return html`<p class="note error" role="alert">${result.error}</p>`;
  return html`<${ModelCheck} result=${result} />`;
}
