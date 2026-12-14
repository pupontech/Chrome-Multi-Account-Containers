// Site helpers: turn a URL into the "site" whose cookies are swapped as one unit,
// and expand a site into the group of sites that share one sign-in.

// Two-level public suffixes common enough to matter. Not the full Public Suffix List,
// but wrong answers here only make a swap a little wider or narrower, never unsafe.
const MULTI_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk', 'me.uk', 'net.uk', 'nhs.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'org.nz', 'net.nz', 'govt.nz', 'ac.nz',
  'co.za', 'org.za', 'gov.za',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  'co.kr', 'or.kr', 'ac.kr',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.mx', 'org.mx', 'gob.mx',
  'com.ar', 'com.co', 'com.pe', 'com.tr', 'com.sg', 'com.my', 'com.hk', 'com.tw', 'com.cn', 'net.cn', 'org.cn',
  'co.il', 'org.il', 'ac.il', 'co.id', 'or.id', 'co.th', 'in.th',
  'com.ph', 'com.vn', 'com.pk', 'com.ng', 'com.eg', 'com.sa', 'com.ua',
]);

// Sites that sign you in together. Claiming one for a container claims them all,
// so a login redirect to the identity provider uses the same container's session.
const SITE_GROUPS = [
  // Microsoft 365 / Entra ID / Microsoft account
  ['microsoftonline.com', 'microsoftonline-p.com', 'microsoft.com', 'microsoft365.com', 'cloud.microsoft',
    'office.com', 'office.net', 'office365.com', 'office365.us', 'officeapps.live.com', 'live.com', 'live.net',
    'outlook.com', 'sharepoint.com', 'sharepointonline.com', 'onmicrosoft.com', 'msauth.net', 'msftauth.net',
    'msauthimages.net', 'msidentity.com', 'azure.com', 'azure.net', 'windowsazure.com', 'windows.net',
    'powerbi.com', 'dynamics.com', 'powerapps.com', 'powerautomate.com', 'teams.cdn.office.net',
    'skype.com', 'onenote.com', 'onedrive.com', 'sway.cloud.microsoft', 'visualstudio.com', 'azure-api.net'],
  // Google
  ['google.com', 'googleusercontent.com', 'gmail.com', 'youtube.com', 'googleapis.com', 'withgoogle.com', 'gstatic.com'],
  // Amazon / AWS
  ['amazon.com', 'aws.amazon.com', 'awsapps.com', 'amazonaws.com', 'signin.aws'],
  // Atlassian
  ['atlassian.com', 'atlassian.net', 'jira.com', 'bitbucket.org', 'trello.com'],
  // Salesforce
  ['salesforce.com', 'force.com', 'my.salesforce.com', 'salesforce-setup.com', 'visualforce.com', 'lightning.force.com'],
  // Zoho
  ['zoho.com', 'zoho.eu', 'zohoaccounts.com'],
  // Apple
  ['apple.com', 'icloud.com'],
  // Dropbox
  ['dropbox.com', 'dropboxusercontent.com'],
  // Okta
  ['okta.com', 'oktacdn.com', 'okta-emea.com'],
];

const groupIndex = new Map();
for (const group of SITE_GROUPS) {
  const sites = [...new Set(group.map(siteOfHostname))];
  for (const s of sites) groupIndex.set(s, sites);
}

function isIp(hostname) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

export function siteOfHostname(hostname) {
  hostname = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!hostname || isIp(hostname)) return hostname;
  const parts = hostname.split('.');
  if (parts.length <= 2) return hostname;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo)) return parts.slice(-3).join('.');
  return lastTwo;
}

// Returns the site for an http(s)/ws(s) URL, or null for anything else.
export function siteOfUrl(url) {
  try {
    const u = new URL(url);
    if (!/^(https?|wss?):$/.test(u.protocol)) return null;
    return siteOfHostname(u.hostname) || null;
  } catch {
    return null;
  }
}

export function hostnameOfUrl(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function expandSites(sites) {
  const out = new Set();
  for (const s of sites) {
    if (!s) continue;
    out.add(s);
    const g = groupIndex.get(s);
    if (g) g.forEach((x) => out.add(x));
  }
  return [...out];
}
