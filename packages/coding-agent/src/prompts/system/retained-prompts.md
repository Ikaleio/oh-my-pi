Earlier conversation in chronological order. User entries are the user's own words. Assistant entries record prior work and may contain provisional conclusions. Later user corrections take precedence. These excerpts supplement the archive below. Tool results may be missing.
Coordination entries are messages sent to other agents. Intent entries are selected tool call titles from otherwise silent turns. They describe attempted actions and cannot establish their results.
{% if truncated %}

The retained budget ran out. Older prompts may be missing and the earliest remaining user prompt may be incomplete.
{% endif %}
{% if repliesTruncated %}

Older assistant replies were omitted. Check the original history if a missing decision affects the next step.
{% endif %}
{% for turn in turns %}

[{{ turn.role }}]
{{ turn.text }}
{% endfor %}
