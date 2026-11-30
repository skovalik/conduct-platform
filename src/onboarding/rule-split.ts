// conduct-platform, authored by Stefan Kovalik <stefan@aurochs.agency>. https://github.com/skovalik/conduct-platform. MIT License (see LICENSE).
// Universal-core vs author-personal rule split (plan section 10). The golden rules
// and the thinking/verification discipline are universal core (installed). The
// memory cadence, the neurotype tuning, and the anti-sycophancy style are OFFERED
// and EXPLAINED ("the author runs this because X; keep, adjust, or drop"), never
// silently installed as law.

export type RuleClass = "universal-core" | "offered-explained" | "required-when-enterprise";

export interface RuleGroup {
  id: string;
  title: string;
  ruleClass: RuleClass;
  why?: string; // for offered groups: why the author runs it, so the user can choose
}

export const RULE_SPLIT: RuleGroup[] = [
  { id: "golden-rules", title: "The 8 Golden Rules", ruleClass: "universal-core" },
  {
    id: "thinking-verifying",
    title: "Thinking, planning, and verification discipline",
    ruleClass: "universal-core",
  },
  {
    id: "session-memory",
    title: "Session Memory Protocol (continuous-snapshot cadence)",
    ruleClass: "offered-explained",
    why: "Continuous snapshots exist because context loss between sessions is costly, especially for ADHD-pattern workflows. It benefits everyone; keep it, tune the cadence, or drop it.",
  },
  {
    id: "neurotype",
    title: "Neurotype tuning",
    ruleClass: "offered-explained",
    why: "The protocol was shaped for ADHD-pattern / neurodivergent workflows. The {{NEUROTYPE}} token tunes tone only; the protocol stays regardless. Set it to your own neurotype or leave it neutral.",
  },
  {
    id: "anti-sycophancy",
    title: "Anti-Sycophancy Protocol",
    ruleClass: "offered-explained",
    why: "The author wants an honest working partner over a validator. Keep it, soften it, or drop it to taste.",
  },
  {
    id: "enterprise-boundary",
    title: "Enterprise boundary rules (three zones, gated offers, disclosure)",
    ruleClass: "required-when-enterprise",
    why: "In the enterprise conduct profile this group is installed as law, not offered: the boundary is the profile's reason to exist. It is absent entirely from personal installs.",
  },
];

export function requiredWhenEnterprise(): RuleGroup[] {
  return RULE_SPLIT.filter((g) => g.ruleClass === "required-when-enterprise");
}

export function universalCore(): RuleGroup[] {
  return RULE_SPLIT.filter((g) => g.ruleClass === "universal-core");
}

export function offered(): RuleGroup[] {
  return RULE_SPLIT.filter((g) => g.ruleClass === "offered-explained");
}

// The offer text the bootstrap presents: each offered group with its rationale
// and a keep/adjust/drop choice. Never silently installed. The enterprise
// boundary group is the exception and says so: in the enterprise profile it is
// installed as law (the profile's reason to exist), never offered.
export function renderOffer(profile: "personal" | "enterprise" = "personal"): string {
  const lines = ["These parts are OFFERED, not installed as law. For each: keep, adjust, or drop.\n"];
  for (const g of offered()) {
    lines.push(`- ${g.title}`);
    lines.push(`    Why the author runs it: ${g.why}`);
  }
  if (profile === "enterprise") {
    lines.push("");
    for (const g of requiredWhenEnterprise()) {
      lines.push(`- ${g.title} (INSTALLED AS LAW in this profile, not offered)`);
      lines.push(`    Why: ${g.why}`);
    }
  }
  return lines.join("\n") + "\n";
}
