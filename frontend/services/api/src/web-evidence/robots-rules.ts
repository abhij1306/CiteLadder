import robotsParser from 'robots-parser';

import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';

const RULE_FIELDS = new Set(['allow', 'disallow']);

function robotsLine(raw: string) {
  const line = raw.split('#', 1)[0] ?? '';
  const colon = line.indexOf(':');
  return {
    field: line.slice(0, Math.max(colon, 0)).trim().toLowerCase(),
    value: line.slice(colon + 1).trim(),
  };
}

const groupToken = (value: string) => value.toLowerCase().split('/', 1)[0]?.trim() ?? '';

function productToken(value: string) {
  const agent = value.toLowerCase();
  return agent.startsWith('*') ? '*' : (/^[a-z_-]+/u.exec(agent)?.[0] ?? '');
}

const READ_AGENTS: ReadonlySet<string> = new Set([
  '*',
  productToken(policy.web_fetch.user_agent),
  ...policy.crawlers.bots.flatMap((bot) => bot.robots_tokens.map(productToken)),
]);

class AgentRun {
  readonly agents = new Set<string>();
  #open = false;
  name(agent: string) {
    if (!this.#open) this.agents.clear();
    this.#open = true;
    if (READ_AGENTS.has(agent)) this.agents.add(agent);
  }
  close() {
    this.#open = false;
  }
}

class Bucket {
  readonly #lines: string[] = [];
  #rules: ReturnType<typeof robotsParser> | undefined;
  readonly #origin: string;
  constructor(origin: string) {
    this.#origin = origin;
  }
  add(line: string) {
    this.#lines.push(line);
  }
  strongest(url: string) {
    this.#rules ??= parsed(this.#origin, this.#lines);
    return this.#lines[this.#rules.getMatchingLineNumber(url, '*') - 2];
  }
}

const parsed = (origin: string, lines: readonly string[]) =>
  robotsParser(`${origin}/robots.txt`, ['User-agent: *', ...lines].join('\n'));

type RobotsLimits = { maxRules: number; maxGroups: number; maxWildcards: number };

class NamedAgent {
  delay?: number;
  readonly buckets = new Set<Bucket>();
  unchecked = false;
  #rules = 0;
  #wildcards = 0;
  readonly #limits: RobotsLimits;
  constructor(limits: RobotsLimits) {
    this.#limits = limits;
  }
  add(bucket: Bucket, wildcards: number) {
    if (this.unchecked) return;
    this.buckets.add(bucket);
    this.#rules++;
    this.#wildcards += wildcards;
    this.unchecked =
      this.#rules > this.#limits.maxRules ||
      this.buckets.size > this.#limits.maxGroups ||
      this.#wildcards > this.#limits.maxWildcards;
    if (this.unchecked) this.buckets.clear();
  }
}

class RobotsReader {
  readonly groups = new Set<string>();
  readonly agents = new Map<string, NamedAgent>();
  readonly sitemaps: string[] = [];
  readonly #buckets = new Map<string, Bucket>();
  readonly #ruled = new AgentRun();
  readonly #delayed = new AgentRun();
  readonly #named = new AgentRun();
  readonly #origin: string;
  readonly #limits: RobotsLimits;
  count = 0;
  constructor(origin: string, limits: RobotsLimits) {
    this.#origin = origin;
    this.#limits = limits;
  }

  read(raw: string) {
    const { field, value } = robotsLine(raw);
    if (!field) return;
    if (field === 'user-agent') {
      this.#agent(value);
      return;
    }
    this.#delayed.close();
    this.#named.close();
    if (field === 'sitemap' && value) this.sitemaps.push(value);
    if (field === 'crawl-delay') this.#delay(Number(value));
    if (!RULE_FIELDS.has(field)) return;
    this.#ruled.close();
    this.#rule(field, value);
  }
  #agent(value: string) {
    const agent = productToken(value);
    this.#ruled.name(agent);
    this.#delayed.name(agent);
    this.#named.name(groupToken(value));
    if (READ_AGENTS.has(agent) && !this.agents.has(agent))
      this.agents.set(agent, new NamedAgent(this.#limits));
  }
  #delay(delay: number) {
    this.#seen();
    if (Number.isNaN(delay)) return;
    for (const agent of this.#delayed.agents) {
      const named = this.agents.get(agent);
      if (named) named.delay = delay;
    }
  }
  #rule(field: string, value: string) {
    this.#seen();
    const { agents } = this.#ruled;
    if (!value || !agents.size) return;
    const key = [...agents].toSorted(compareText).join(' ');
    const bucket = this.#buckets.get(key) ?? new Bucket(this.#origin);
    this.#buckets.set(key, bucket);
    bucket.add(`${field}: ${value}`);
    this.count++;
    const wildcards = value.split('*').length - 1;
    for (const agent of agents) this.agents.get(agent)?.add(bucket, wildcards);
  }
  #seen() {
    for (const agent of this.#named.agents) this.groups.add(agent);
  }
}

const REMEMBERED_URLS = 128;

class SiteRules {
  readonly #winners = new Map<string, Map<Bucket, string | undefined>>();
  readonly #reader: RobotsReader;
  readonly #origin: string;
  constructor(origin: string, reader: RobotsReader) {
    this.#origin = origin;
    this.#reader = reader;
  }
  #named(agent: string) {
    const { agents } = this.#reader;
    return agents.get(productToken(agent)) ?? agents.get('*');
  }
  #winnersFor(url: string) {
    const known = this.#winners.get(url);
    if (known) return known;
    if (this.#winners.size >= REMEMBERED_URLS) this.#winners.clear();
    const winners = new Map<Bucket, string | undefined>();
    this.#winners.set(url, winners);
    return winners;
  }
  checks(agent: string) {
    return this.#named(agent)?.unchecked !== true;
  }
  isAllowed(url: string, agent: string) {
    if (!this.checks(agent)) return undefined;
    const winners = this.#winnersFor(url);
    const lines = [...(this.#named(agent)?.buckets ?? [])].flatMap((bucket) => {
      if (!winners.has(bucket)) winners.set(bucket, bucket.strongest(url));
      return winners.get(bucket) ?? [];
    });
    return parsed(this.#origin, lines).isAllowed(url, '*');
  }
  getCrawlDelay(agent: string) {
    return this.#named(agent)?.delay;
  }
  getSitemaps() {
    return [...this.#reader.sitemaps];
  }
}

export function readRobots(origin: string, body: string, limits: RobotsLimits) {
  const reader = new RobotsReader(origin, limits);
  for (const raw of body.split(/\r\n|\r|\n/u)) reader.read(raw);
  return { rules: new SiteRules(origin, reader), groups: reader.groups, count: reader.count };
}
