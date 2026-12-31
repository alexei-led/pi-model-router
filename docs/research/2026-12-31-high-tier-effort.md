# High-tier effort study (2026-12-31)

An internal experiment ran 172 Pi trials across four hard steps in one Go
project. Each solution was checked with hidden tests. Two reviewers scored
solutions blind where a review was available. The relevant configurations
are below; the cost figures use list prices, not observed charges.

| Pi model and effort | Passes | List USD/task | Median seconds | Blind score / 5 |
| ------------------- | -----: | ------------: | -------------: | --------------: |
| Terra 6.1 high      |  12/12 |         0.029 |             69 |            4.38 |
| Terra 6.1 xhigh     |  12/12 |         0.041 |            106 |            4.56 |
| Terra 6.1 max       |  12/12 |         0.174 |            505 |    Not reviewed |
| Sol 6.2 low         |  12/12 |         0.044 |             63 |            4.25 |
| Sol 6.2 medium      |  12/12 |         0.075 |            105 |            4.59 |
| Sol 6.2 high        |  12/12 |         0.106 |            151 |            4.47 |
| Sol 6.2 xhigh       |  12/12 |         0.146 |            218 |    Not reviewed |

On the same steps in Claude Code on 2026-12-28, Opus 5.6 medium
passed 12/12 at 0.306 USD/task, high passed 12/12 at 0.346 USD/task,
and xhigh passed 11/12 at 0.499 USD/task. The blind differences between
high and medium were not statistically significant for Opus or Sol.

These results support using medium effort as the balanced high-tier starting
point, offering high in quality mode, and using Terra/xhigh as the OpenAI
cost option for hard turns. They do not establish quality equivalence.
Only eight solutions per reviewed setting were scored, and the tasks were
short, single-prompt requests in one project. No long sessions, cache
behavior or provider-specific deployment equivalence were verified.

The evidence does not become a live Auto capability rating. Auto uses
operator evidence for the exact provider/model and effective effort. When
changing a ladder, check coverage for the new pairs rather than carrying a
rating over from another effort. See [offline evidence
coverage](../testing/evaluation-026/README.md#bring-your-own-evidence) and
the [current routing preferences](../routing-modes.md).
