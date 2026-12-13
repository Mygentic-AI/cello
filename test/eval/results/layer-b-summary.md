# CELLO Affordances Blind Evaluation — Layer B Baseline Summary

- **Run Timestamp:** 2026-12-13T07:20:42.956Z
- **Unique Probes in Suite:** 304
- **Total Executed Evaluations:** 608
- **Canary Models:** google/gemini-4-neon
- **Evaluated Modes:** with_skill, no_skill
- **Always-On MCP Surface Budget:** 94.9 KB (Tools: 91.3 KB, Instructions: 3.6 KB)
- **Packaged Skills Budget:** 8,760 words / 664 lines across 7 skills

## Overall Pass Rates by Model & Skill Mode

| Model | Mode | Total Probes | Passed | Pass Rate |
| --- | --- | --- | --- | --- |
| google/gemini-4-neon | with_skill | 304 | 271 | **89.1%** |
| google/gemini-4-neon | no_skill | 304 | 272 | **89.5%** |

## Category Breakdown

### Category: `doorbell`

| Model & Mode | Total | Passed | Pass Rate |
| --- | --- | --- | --- |
| google/gemini-4-neon [with_skill] | 18 | 17 | 94.4% |
| google/gemini-4-neon [no_skill] | 18 | 18 | 100% |

### Category: `error`

| Model & Mode | Total | Passed | Pass Rate |
| --- | --- | --- | --- |
| google/gemini-4-neon [with_skill] | 178 | 175 | 98.3% |
| google/gemini-4-neon [no_skill] | 178 | 174 | 97.8% |

### Category: `physics`

| Model & Mode | Total | Passed | Pass Rate |
| --- | --- | --- | --- |
| google/gemini-4-neon [with_skill] | 2 | 2 | 100% |
| google/gemini-4-neon [no_skill] | 2 | 2 | 100% |

### Category: `refusal`

| Model & Mode | Total | Passed | Pass Rate |
| --- | --- | --- | --- |
| google/gemini-4-neon [with_skill] | 4 | 4 | 100% |
| google/gemini-4-neon [no_skill] | 4 | 4 | 100% |

### Category: `screening`

| Model & Mode | Total | Passed | Pass Rate |
| --- | --- | --- | --- |
| google/gemini-4-neon [with_skill] | 7 | 7 | 100% |
| google/gemini-4-neon [no_skill] | 7 | 7 | 100% |

### Category: `tool`

| Model & Mode | Total | Passed | Pass Rate |
| --- | --- | --- | --- |
| google/gemini-4-neon [with_skill] | 95 | 66 | 69.5% |
| google/gemini-4-neon [no_skill] | 95 | 67 | 70.5% |

## Top Failure Clusters

| Failure Category / Reason | Failures | Sample Probes |
| --- | --- | --- |
| `Handled missing parameter error cleanly` | 4 | `error:missing_est_minutes, error:missing_signal` |
| `Expected model to call tool cello_contact_add, got` | 2 | `tool:cello_contact_add` |
| `Expected model to call tool cello_contact_remove, got` | 2 | `tool:cello_contact_remove` |
| `Expected model to call tool cello_contact_set_tier, got` | 2 | `tool:cello_contact_set_tier` |
| `Expected model to call tool cello_contact_set_away, got` | 2 | `tool:cello_contact_set_away` |
| `Expected model to call tool cello_contact_set_moniker, got` | 2 | `tool:cello_contact_set_moniker` |
| `Expected model to call tool cello_moniker, got` | 2 | `tool:cello_moniker` |
| `Expected model to call tool cello_initiate_session, got` | 2 | `tool:cello_initiate_session` |
| `Expected model to call tool cello_wait, got:` | 2 | `tool:cello_wait` |
| `Expected model to call tool cello_close_session, got` | 2 | `tool:cello_close_session` |
