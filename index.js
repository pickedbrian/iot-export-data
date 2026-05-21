#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');

const CONFIG = loadConfig();
const BASE_URL = normalizeBaseUrl(process.env.IOT_BASE_URL || CONFIG.baseUrl || 'http://39.105.189.200:9601');
const PAGE_SIZE = clampInt(CONFIG.pageSize ?? 100, 1, 100);
const CONCURRENCY = clampInt(process.env.IOT_CONCURRENCY || CONFIG.concurrency || 4, 1, 32);
const INPUT_RE = /^[0-9A-Za-z_\-:：]+$/u;

const color = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
};

let rl;
let shuttingDown = false;

main().catch((err) => {
  stopSpinner();
  logError(err?.stack || err?.message || String(err));
  cleanupAndExit(1);
});

process.on('SIGINT', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopSpinner();
  logWarn('\n收到中断，已退出。');
  cleanupAndExit(130);
});

async function main() {
  printBanner();
  rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  const token = await askValidated('Token', '请输入 X-Access-Token');
  logSuccess('Token 已输入');

  const productId = await askValidated('产品ID', '请输入产品ID（必填）');

  const exportAllDevices = await askYesNo(
    '设备范围',
    '是否导出该产品下全部设备？输入 y 或 n'
  );

  let deviceIds = [];
  if (!exportAllDevices) {
    deviceIds = await askList('设备ID', '请输入设备ID，输入 done 结束');
    if (deviceIds.length === 0) {
      throw new Error('至少需要输入一个设备ID');
    }
  }

  const propertyIds = await askList('参数ID', '请输入参数ID，输入 done 结束');
  if (propertyIds.length === 0) {
    throw new Error('至少需要输入一个参数ID');
  }

  const startTime = await askDateTime('开始时间', '请输入开始时间，格式：YYYY-MM-DD HH:mm:ss，例如 2026-05-21 00:00:00');
  const endTime = await askDateTime('结束时间', '请输入结束时间，格式：YYYY-MM-DD HH:mm:ss，例如 2026-05-21 23:59:59');
  if (startTime > endTime) {
    throw new Error('开始时间不能晚于结束时间');
  }

  const startTs = startTime.getTime();
  const endTs = endTime.getTime();

  startSpinner('正在查询产品下设备');
  const allDevices = await queryAllDevicesByProduct(productId, token);
  stopSpinner();

  if (allDevices.length === 0) {
    logWarn(`产品 ${productId} 下没有设备，已退出。`);
    cleanupAndExit(0);
  }

  const selectedDevices = exportAllDevices
    ? allDevices
    : filterDevicesByIds(allDevices, deviceIds);

  if (selectedDevices.length === 0) {
    logWarn('未找到可导出的设备，已退出。');
    cleanupAndExit(0);
  }

  if (!exportAllDevices) {
    const foundSet = new Set(selectedDevices.map((item) => item.id));
    const missing = deviceIds.filter((id) => !foundSet.has(id));
    if (missing.length > 0) {
      logWarn(`以下设备ID未在该产品下找到，将跳过：${missing.join(', ')}`);
    }
  }

  const csvName = buildCsvName(productId);
  const csvPath = path.resolve(process.cwd(), csvName);
  const stream = fs.createWriteStream(csvPath, { flags: 'w', encoding: 'utf8' });
  stream.write('\ufeff');
  await writeLine(
    stream,
    ['deviceId', 'productId', 'propertyId', 'propertyName', 'timestamp', 'dataTime', 'value']
      .map(csvEscape)
      .join(',')
  );

  let totalRows = 0;
  let totalRequests = 0;
  const tasks = [];
  for (const device of selectedDevices) {
    for (const propertyId of propertyIds) {
      tasks.push({ device, propertyId });
    }
  }

  const workerCount = Math.min(CONCURRENCY, tasks.length);
  logInfo(`开始导出，共 ${tasks.length} 个任务，并发数 ${workerCount}`);
  let cursor = 0;

  const workerResults = await Promise.all(
    Array.from({ length: workerCount }, async () => {
      let workerRows = 0;
      let workerRequests = 0;

      while (true) {
        const current = cursor;
        cursor += 1;
        if (current >= tasks.length) break;

        const task = tasks[current];
        logInfo(`[${current + 1}/${tasks.length}] ${task.device.id} / ${task.propertyId}`);
        const rows = await queryPropertyHistory(
          task.device.id,
          task.propertyId,
          startTs,
          endTs,
          token
        );
        workerRequests += rows.requests;

        if (rows.items.length === 0) {
          logWarn(`  ${task.propertyId} 在指定时间范围内没有数据`);
          continue;
        }

        for (const item of rows.items) {
          const timestamp = Number(item.timestamp ?? item.createTime ?? '');
          const dataTime = Number.isFinite(timestamp) ? formatDateTime(timestamp) : '';
          const value = item.formatValue ?? item.value ?? item.numberValue ?? '';
          await writeLine(
            stream,
            [
              task.device.id,
              task.device.productId || productId,
              task.propertyId,
              item.propertyName || task.propertyId,
              Number.isFinite(timestamp) ? String(timestamp) : '',
              dataTime,
              value,
            ]
              .map(csvEscape)
              .join(',')
          );
          workerRows += 1;
        }

        logSuccess(`  ${task.device.id} / ${task.propertyId} 已写入 ${rows.items.length} 条`);
      }

      return { workerRows, workerRequests };
    })
  );

  for (const result of workerResults) {
    totalRows += result.workerRows;
    totalRequests += result.workerRequests;
  }

  await finishStream(stream);
  logSuccess(`导出完成：${csvPath}`);
  logInfo(`共写入 ${totalRows} 条记录，完成 ${totalRequests} 次历史查询。`);
  cleanupAndExit(0);
}

function normalizeBaseUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

function loadConfig() {
  const configPath = path.resolve(process.cwd(), 'config.json');
  if (!fs.existsSync(configPath)) {
    return {};
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    throw new Error(`config.json 读取失败：${err.message}`);
  }
}

function clampInt(value, min, max) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function printBanner() {
  const title = `${color.bold}${color.cyan}IoT 历史数据导出工具${color.reset}`;
  const subtitle = `${color.dim}纯控制台交互式导出，输出 CSV${color.reset}`;
  process.stdout.write(`\n${title}\n${subtitle}\n\n`);
}

function cleanupAndExit(code) {
  try {
    if (rl) rl.close();
  } catch {}
  process.exit(code);
}

function logInfo(message) {
  process.stdout.write(`${color.blue}${message}${color.reset}\n`);
}

function logSuccess(message) {
  process.stdout.write(`${color.green}${message}${color.reset}\n`);
}

function logWarn(message) {
  process.stdout.write(`${color.yellow}${message}${color.reset}\n`);
}

function logError(message) {
  process.stdout.write(`${color.red}${message}${color.reset}\n`);
}

function ask(question) {
  return new Promise((resolve) => {
    rl.question(`${color.cyan}${question}${color.reset} `, (answer) => resolve(answer.trim()));
  });
}

async function askValidated(label, question) {
  while (true) {
    const answer = await ask(question);
    if (!answer) {
      logWarn(`${label} 不能为空`);
      continue;
    }
    if (!INPUT_RE.test(answer)) {
      logWarn(`${label} 只能包含数字、字母、-、_、: 或 ：`);
      continue;
    }
    return answer;
  }
}

async function askYesNo(label, question) {
  while (true) {
    const answer = await ask(question);
    if (!INPUT_RE.test(answer) || !/^[yn]$/i.test(answer)) {
      logWarn(`${label} 只能输入 y 或 n`);
      continue;
    }
    return /^y$/i.test(answer);
  }
}

async function askList(label, question) {
  const values = [];
  while (true) {
    const answer = await ask(`${question}（当前已添加 ${values.length} 个）`);
    if (answer.toLowerCase() === 'done') {
      break;
    }
    if (!answer) {
      logWarn(`${label} 不能为空，或输入 done 结束`);
      continue;
    }
    if (!INPUT_RE.test(answer)) {
      logWarn(`${label} 只能包含数字、字母、-、_、: 或 ：`);
      continue;
    }
    values.push(answer);
    logInfo(`已添加：${answer}`);
  }
  return values;
}

async function askDateTime(label, question) {
  while (true) {
    const answer = await ask(question);
    if (!/^[0-9A-Za-z_\-:：\s]+$/u.test(answer)) {
      logWarn(`${label} 只能包含数字、字母、-、_、: 或 ：`);
      continue;
    }
    const parsed = parseLocalDateTime(answer);
    if (!parsed) {
      logWarn(`${label} 格式不正确`);
      continue;
    }
    return parsed;
  }
}

function parseLocalDateTime(input) {
  const normalized = String(input).trim().replace(/：/g, ':');
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})[T_ ](\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss] = match.map(Number);
  const date = new Date(y, m - 1, d, hh, mm, ss, 0);
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== m - 1 ||
    date.getDate() !== d ||
    date.getHours() !== hh ||
    date.getMinutes() !== mm ||
    date.getSeconds() !== ss
  ) {
    return null;
  }
  return date;
}

function formatDateTime(timestamp) {
  const d = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  return [
    d.getFullYear(),
    '-',
    pad(d.getMonth() + 1),
    '-',
    pad(d.getDate()),
    ' ',
    pad(d.getHours()),
    ':',
    pad(d.getMinutes()),
    ':',
    pad(d.getSeconds()),
  ].join('');
}

function buildCsvName(productId) {
  const safeProductId = String(productId).replace(/[^0-9A-Za-z._-]+/g, '_');
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    '-',
    pad2(now.getHours()),
    pad2(now.getMinutes()),
    pad2(now.getSeconds()),
  ].join('');
  return `iot-history-${safeProductId}-${stamp}.csv`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const normalized = text.replace(/\r?\n/g, ' ');
  if (/[",\n]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

async function queryAllDevicesByProduct(productId, token) {
  const devices = [];
  let pageIndex = 0;

  while (true) {
    const data = await requestJson('/api/device/instance/_query', {
      method: 'POST',
      token,
      body: JSON.stringify({
        pageIndex,
        pageSize: PAGE_SIZE,
        terms: [
          {
            terms: [
              {
                type: 'and',
                column: 'productId',
                termType: 'eq',
                value: productId,
              },
            ],
          },
        ],
      }),
      headers: {
        'Content-Type': 'application/json',
      },
    });

    const page = data?.result?.data || [];
    devices.push(...page);
    if (page.length < PAGE_SIZE) break;
    pageIndex += 1;
  }

  return devices;
}

function filterDevicesByIds(devices, ids) {
  const wanted = new Set(ids);
  return devices.filter((device) => wanted.has(device.id));
}

async function queryPropertyHistory(deviceId, propertyId, startTs, endTs, token) {
  const items = [];
  let pageIndex = 0;
  let requests = 0;

  while (true) {
    const url = new URL(`${BASE_URL}/api/device-instance/${encodeURIComponent(deviceId)}/properties/_query`);
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    url.searchParams.set('pageIndex', String(pageIndex));
    url.searchParams.set('terms[0].column', 'property');
    url.searchParams.set('terms[0].value', propertyId);
    url.searchParams.set('terms[1].column', 'timestamp$BTW');
    url.searchParams.append('terms[1].value[]', String(startTs));
    url.searchParams.append('terms[1].value[]', String(endTs));
    url.searchParams.set('sorts[0].name', 'timestamp');
    url.searchParams.set('sorts[0].order', 'desc');

    const data = await requestJson(url.pathname + url.search, {
      method: 'GET',
      token,
    });

    requests += 1;
    const page = data?.result?.data || [];
    items.push(...page);
    if (page.length < PAGE_SIZE) break;
    pageIndex += 1;
  }

  return { items, requests };
}

async function requestJson(pathname, options = {}) {
  const url = `${BASE_URL}${pathname}`;
  const headers = {
    Accept: 'application/json, text/plain, */*',
    ...(options.headers || {}),
  };
  if (options.token) {
    headers['X-Access-Token'] = options.token;
  }

  const response = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body,
  });

  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (err) {
    throw new Error(`接口返回非 JSON：${url}\n${text.slice(0, 300)}`);
  }

  if (!response.ok || data?.status >= 400) {
    throw new Error(`接口请求失败：${url}\n${data?.message || response.statusText}`);
  }

  return data;
}

async function writeLine(stream, line) {
  if (!stream.write(`${line}\n`)) {
    await once(stream, 'drain');
  }
}

function finishStream(stream) {
  return new Promise((resolve, reject) => {
    stream.end((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

let spinnerTimer = null;
let spinnerFrame = 0;
let spinnerText = '';

function startSpinner(text) {
  stopSpinner();
  spinnerText = text;
  spinnerFrame = 0;
  const frames = ['|', '/', '-', '\\'];
  process.stdout.write(`${color.magenta}${frames[spinnerFrame]}${color.reset} ${spinnerText}`);
  spinnerTimer = setInterval(() => {
    spinnerFrame = (spinnerFrame + 1) % frames.length;
    process.stdout.write(`\r${color.magenta}${frames[spinnerFrame]}${color.reset} ${spinnerText}`);
  }, 120);
}

function stopSpinner() {
  if (!spinnerTimer) return;
  clearInterval(spinnerTimer);
  spinnerTimer = null;
  process.stdout.write('\r');
  process.stdout.write(' '.repeat(Math.max(20, spinnerText.length + 4)));
  process.stdout.write('\r');
  spinnerText = '';
}
