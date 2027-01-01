// checkin/plans.mjs —— 签到站点计划表（默认表只是候选，用户可增删，不改代码）
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR, ensureDir, readJson, writeJson, nowISO } from '../lib/util.mjs';

export const SITES_PATH = path.join(STATE_DIR, 'checkin', 'sites.json');

/**
 * 站点模型
 * id       唯一键
 * name     显示名
 * url      签到页
 * enabled  是否参与 run（默认关，先 probe 再开）
 * doneRe   页面文本命中即「今天已签」
 * labelRe  按钮文本命中即「这是签到按钮」
 * verified 是否有人真跑通过（我自己实测过的才置 true）
 */
export const DEFAULT_SITES = [
  {
    id: 'doubao',
    name: '豆包（网页版）',
    url: 'https://www.doubao.com/chat/',
    enabled: false,
    doneRe: '今日已签|已签到|明天再来|已领取',
    labelRe: '^签到$|^每日签到$|^打卡$|^领取$',
    verified: false,
    loginRequired: true,
    note: '2026-11-04 实测：未登录时页面只有 197 字（无签到入口）。要先在 Edge 里登录一次。',
  },
  {
    id: 'tiangong',
    name: '天工 AI',
    url: 'https://www.tiangong.cn/',
    enabled: false,
    doneRe: '今日已签|已签到|明天再来|连续签到\\s*\\d+\\s*天',
    labelRe: '^签到$|^立即签到$|^打卡$|^领取$',
    verified: false,
    loginRequired: true,
    note: '2026-11-04 实测：未登录，页面 3277 字里没有任何"签到/打卡/领取"字样，签到口大概在登录后的活动中心。',
  },
  {
    id: 'chatglm',
    name: '智谱清言',
    url: 'https://chatglm.cn/',
    enabled: false,
    doneRe: '今日已签|已签到|已领取',
    labelRe: '^签到$|^每日签到$|^领取积分$',
    verified: false,
    loginRequired: true,
    note: '2026-11-04 实测：只探到侧栏「登录 / 登录送积分好礼」，签到在登录后。',
  },
  {
    id: 'qianwen',
    name: '千问（原通义）',
    url: 'https://www.qianwen.com/',
    enabled: false,
    doneRe: '今日已签|已签到|已完成',
    labelRe: '^签到$|^立即领取$',
    verified: false,
    loginRequired: true,
    note: '2026-11-04 实测：未登录，页面 198 字，无签到入口。阿里系多在「任务中心」，可能要改 url。',
  },
  {
    id: 'yuanbao',
    name: '腾讯元宝',
    url: 'https://yuanbao.tencent.com/chat',
    enabled: false,
    doneRe: '今日已签|已签到|已领取',
    labelRe: '^签到$|^每日签到$|^领取$',
    verified: false,
    loginRequired: true,
    note: '2026-11-04 实测：未登录，页面 195 字，无签到入口（要微信扫码后才有）。',
  },
];

/**
 * ⚠️ 2026-11-04 实测结论（别当成"已经能用"）：
 * 上面 5 个站全部未通过「真签到」验收 —— 共同原因是 Edge 的 profile 里没有任何 AI 站的登录态，
 * 签到入口要登录后才渲染出来。要让自动签到真跑起来，顺序是：
 *   ① 人工在 Edge 里登录一次（登录态会留在 9334 那个 profile 里）
 *   ② node cli.mjs checkin probe --url <签到页> 看有没有探到按钮
 *   ③ 探到了再 checkin on <id>，最后 checkin run（默认只探不点）
 * 这条链路是通的（PROBE_JS / LOCATE_JS / Input.dispatchMouseEvent 三连点 / 截图存证都已实现），
 * 缺的只是登录态与每个站真实的按钮文案。
 */

function shape(s) {
  return {
    id: String(s.id || '').trim(),
    name: String(s.name || s.id || '').trim(),
    url: String(s.url || '').trim(),
    enabled: !!s.enabled,
    doneRe: String(s.doneRe || '今日已签|已签到|已领取'),
    labelRe: String(s.labelRe || '^签到$|^打卡$'),
    verified: !!s.verified,
    loginRequired: s.loginRequired !== false,
    note: String(s.note || ''),
    addedAt: s.addedAt || nowISO(),
  };
}

export function loadSites() {
  const f = readJson(SITES_PATH, null);
  if (!f || !Array.isArray(f.sites)) {
    const init = { version: 1, updatedAt: nowISO(), sites: DEFAULT_SITES.map(shape) };
    saveSites(init.sites);
    return init.sites;
  }
  return f.sites.map(shape);
}

export function saveSites(sites) {
  ensureDir(path.dirname(SITES_PATH));
  const obj = { version: 1, updatedAt: nowISO(), sites: sites.map(shape) };
  writeJson(SITES_PATH, obj);
  return obj.sites;
}

export function addSite(patch) {
  const sites = loadSites();
  const s = shape(patch);
  if (!s.id || !s.url) throw new Error('至少要给 --id 和 --url');
  const i = sites.findIndex(x => x.id === s.id);
  if (i >= 0) sites[i] = { ...sites[i], ...s };
  else sites.push(s);
  saveSites(sites);
  return s;
}

export function setEnabled(id, on) {
  const sites = loadSites();
  const s = sites.find(x => x.id === id);
  if (!s) throw new Error(`没有这个站点：${id}`);
  s.enabled = !!on;
  saveSites(sites);
  return s;
}

export function removeSite(id) {
  const sites = loadSites().filter(x => x.id !== id);
  saveSites(sites);
  return sites;
}
