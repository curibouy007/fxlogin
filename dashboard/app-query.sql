select json_build_object(
  'now', now(),
  'state', (select v from public.settings where k = 'state'),
  'paused', (select v from public.settings where k = 'paused'),
  'paused_reason', (select v from public.settings where k = 'paused_reason'),
  'min_confidence', (select v from public.settings where k = 'min_confidence'),
  'decisions', (select v from public.settings where k = 'decisions'),
  'strategies', (select v from public.settings where k = 'strategies'),
  'trades', (select coalesce(json_agg(t order by t.id desc), '[]'::json) from (select id, opened_at, closed_at, symbol, direction, strategy, stake, duration_min, confidence, reason, status, profit from public.trades order by id desc limit 100) t),
  'lessons', (select coalesce(json_agg(l order by l.id desc), '[]'::json) from (select id, created_at, symbol, lesson from public.lessons order by id desc limit 8) l),
  'log', (select coalesce(json_agg(g order by g.id desc), '[]'::json) from (select id, at, msg from public.log order by id desc limit 40) g)
) as d;
