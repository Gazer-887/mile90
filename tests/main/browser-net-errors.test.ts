import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import {
  classifyNavigationFailure,
  classifyNetFailure,
} from '../../src/main/browser-net-errors.js';

/**
 * 加载失败分类的码表正确性。
 *
 * 这些数字直接决定用户看到的建议：把证书错误归成「离线」会让人白折腾网络，
 * 把拒绝连接归成「DNS」会让人去改网址。纯函数，逐类钉住。
 */
describe('classifyNetFailure：六类失败 + 兜底', () => {
  test('DNS 解析失败', () => {
    assert.equal(classifyNetFailure(-105, 'net::ERR_NAME_NOT_RESOLVED').kind, 'dns');
    assert.equal(classifyNetFailure(-137, 'net::ERR_NAME_RESOLUTION_FAILED').kind, 'dns');
  });

  test('服务器拒绝连接', () => {
    for (const code of [-101, -102, -103, -104]) {
      assert.equal(classifyNetFailure(code, 'net::ERR_CONNECTION_REFUSED').kind, 'refused');
    }
  });

  test('超时', () => {
    assert.equal(classifyNetFailure(-7, 'net::ERR_TIMED_OUT').kind, 'timeout');
    assert.equal(classifyNetFailure(-118, 'net::ERR_CONNECTION_TIMED_OUT').kind, 'timeout');
  });

  test('离线 / 地址不可达', () => {
    assert.equal(classifyNetFailure(-106, 'net::ERR_INTERNET_DISCONNECTED').kind, 'offline');
    assert.equal(classifyNetFailure(-109, 'net::ERR_ADDRESS_UNREACHABLE').kind, 'offline');
    assert.equal(classifyNetFailure(-21, 'net::ERR_NETWORK_CHANGED').kind, 'offline');
  });

  test('证书 / TLS 错误（含证书错误区间）', () => {
    assert.equal(classifyNetFailure(-107, 'net::ERR_SSL_PROTOCOL_ERROR').kind, 'ssl');
    assert.equal(classifyNetFailure(-501, 'net::ERR_INSECURE_RESPONSE').kind, 'ssl');
    for (const code of [-200, -201, -202, -219]) {
      assert.equal(classifyNetFailure(code, 'net::ERR_CERT_*').kind, 'ssl', `code ${code}`);
    }
    // 区间外不能误伤
    assert.notEqual(classifyNetFailure(-220, 'x').kind, 'ssl');
    assert.notEqual(classifyNetFailure(-199, 'x').kind, 'ssl');
  });

  test('未知码归 other，且每条结论都带非空建议与原始码', () => {
    const detail = classifyNetFailure(-2, 'net::ERR_FAILED');
    assert.equal(detail.kind, 'other');
    assert.ok(detail.message.length > 0);
    assert.ok(detail.hint.length > 0);
    assert.match(detail.raw, /ERR_FAILED/);
    assert.match(detail.raw, /-2/);
  });
});

describe('classifyNavigationFailure：从异常文本还原错误码', () => {
  test('英文显示与中文工具摘要保留相同分类和原始错误', () => {
    const input = 'net::ERR_NAME_NOT_RESOLVED';
    const english = classifyNavigationFailure(input, 'en-US');
    const chinese = classifyNavigationFailure(input, 'zh-CN');
    assert.equal(english.message, 'The website’s domain name could not be resolved');
    assert.match(english.hint, /Check the address/);
    assert.equal(chinese.message, '网址的域名解析不到');
    assert.equal(english.kind, chinese.kind);
    assert.equal(english.raw, chinese.raw);
  });
  test('结尾的括号数字码', () => {
    assert.equal(classifyNavigationFailure('加载失败（-105）').kind, 'dns');
    assert.equal(classifyNavigationFailure('net::ERR_CONNECTION_REFUSED (-102)').kind, 'refused');
  });

  test('只有 ERR_ 名字时按码表还原', () => {
    assert.equal(classifyNavigationFailure('net::ERR_TIMED_OUT').kind, 'timeout');
    assert.equal(classifyNavigationFailure('net::ERR_INTERNET_DISCONNECTED').kind, 'offline');
    assert.equal(
      classifyNavigationFailure('net::ERR_CERT_AUTHORITY_INVALID').kind,
      'ssl',
    );
  });

  test('识别不了的文本按 other 兜底，不猜具体原因', () => {
    const detail = classifyNavigationFailure('something exploded');
    assert.equal(detail.kind, 'other');
    assert.ok(detail.hint.length > 0);
  });
});