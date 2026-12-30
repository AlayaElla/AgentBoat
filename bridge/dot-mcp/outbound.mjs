import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import os from 'node:os';
import { checkServerIdentity } from 'node:tls';

const denied = new BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) denied.addSubnet(ip, bits);
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6'); // excludes ULA, mapped IPv4, link-local, NAT64 and loopback
denied.addSubnet('2002::', 16, 'ipv6');
denied.addSubnet('2001::', 23, 'ipv6');
denied.addSubnet('2001:db8::', 32, 'ipv6');
denied.addSubnet('3fff::', 20, 'ipv6');
const fakeRange = new BlockList();
fakeRange.addSubnet('198.18.0.0', 15);
const fakeIPv4 = address => isIP(address) === 4 && fakeRange.check(address);

export function localFakeIp() {
  return dns.getServers().some(server => fakeIPv4(server.replace(/:\d+$/, ''))) ||
    Object.values(os.networkInterfaces()).some(entries => entries?.some(ip => ip.internal === false && fakeIPv4(ip.address)));
}

export function publicHost(host) {
  return !isIP(host) && host.length <= 253 && host.includes('.') &&
      host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/(?:^|\.)(?:localhost|local|lan|internal|arpa|ts\.net|invalid)$/.test(host);
}

export async function checkAddresses(host, addresses, detectFakeIp, trustedCdn, check) {
  let fake = false;
  const error = '图片地址须解析至公网，不能包含私网、回环或未授权的保留地址。请重新附图。';
  check(publicHost(host) && addresses.length, error);
  for (const { address, family } of addresses) {
    check(isIP(address) === family && !address.includes('%'), error);
    if (family === 4) {
      check(!denied.check(address), error);
      if (fakeRange.check(address)) fake = true;
    } else {
      check(family === 6 && publicV6.check(address, 'ipv6') && !denied.check(address, 'ipv6'), error);
    }
  }
  if (fake) {
    check(trustedCdn(host), 'Fake-IP 仅允许受信任的 OpenAI 附件 CDN。若客户端支持，请改传 imageBase64。');
    check(await detectFakeIp() === true, '未检测到本机 Fake-IP TUN，请检查代理设置。若客户端支持，请改传 imageBase64。');
  }
}

export function pinnedOptions(url, address, signal) {
  return { agent: false, signal, autoSelectFamily: false, family: address.family,
    rejectUnauthorized: true, servername: url.hostname, checkServerIdentity,
    lookup: (_name, _opts, done) => done(null, address.address, address.family),
  };
}
