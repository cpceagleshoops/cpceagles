-- Game film bookmarks (coll = 'film') are for coaches and admins only: the shared
-- player login never reads them, the same way it never reads coll LIKE 'gscout%'.
-- The policy is restated in full from 20261124000001_baseline_schema.sql with one
-- added condition (the last line); every other condition is unchanged.
-- Safe to run again: it sets the whole definition.
--
-- Before applying to production, compare the live policy with the baseline (DEPLOY.md,
-- step 2). If live differs, merge the live conditions in here first.
--
-- This changes reading only. Writing is governed by the existing insert, update and
-- delete policies on public.docs, which this migration does not touch.

alter policy "team can read" on public.docs
  using (
    public.is_coach()
    or (
      public.is_member()
      and not (coll = 'notes' and coalesce(data->>'vis', '') = 'coach')
      and not (coll = 'plays' and coalesce(data->>'draft', '') = 'true')
      and not (coll = 'events' and coalesce(data->>'who', '') = 'coaches')
      and coll not like 'gscout%'
      and coll <> 'film'
    )
  );
