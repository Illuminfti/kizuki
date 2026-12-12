# Extraction counts and retrieval rechecks

The extraction cursor is the pair of acceptance time and event ID. The sync
rail runs extraction. Count permitted events past that cursor through the
doctor query, applying caller visibility before its cap. A claim timestamp
measures the last model output and cannot stand in for the cursor.

A rebuild may run longer than the recheck interval. Timestamp an unchanged
projection on successful completion. A failed, racy or changing projection
cannot validate a cache hit, even if a later call sees the previous signature.

Regression coverage lives in the serving health and CLI serve runtime tests.
