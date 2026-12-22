-- OPE-1250 — one-time fix, John's OK 2026-12-22 ("yes, fix the three links").
-- Follows docs/bulk-mutation-discipline.md.
--
-- 3 events (and the 15 source citations attached to them) still carry a
-- share.google short link as their source, from before the 10-01 / 12-17
-- fetch fixes. Re-read on prod 2026-12-22: exactly 3 events, 15 citations
-- (7 + 5 + 3), matching the 12-17 list. Each is replaced with the page the
-- link resolves to (resolved 2026-12-17), and source_domain with that page's
-- host (www. stripped, as the column stores it).
--
-- Single writer; old values recorded FIRST as admin_actions
-- 'event.source_url_backfill' rows (one per event, citation count included);
-- every write is keyed on the exact old short link, so a re-run writes
-- nothing and an empty database is a no-op (INSERT … SELECT finds no rows).
--
-- Rollback: for each admin_actions row with action='event.source_url_backfill'
-- and json_extract(payload_json,'$.ticket')='OPE-1250', set events.source_url /
-- source_domain back to $.old_source_url / $.old_source_domain, and
-- event_data_citations.source_url back to $.old_source_url WHERE event_id =
-- target_id AND source_url = $.new_source_url.

INSERT INTO admin_actions (id, action, actor_user_id, target_type, target_id, payload_json, created_at)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), 'event.source_url_backfill', NULL, 'event', e.id,
  json_object('ticket', 'OPE-1250', 'old_source_url', e.source_url, 'old_source_domain', e.source_domain,
              'new_source_url', 'https://www.facebook.com/events/31-park-st-gardner-ma/gardner-elks-1426-annual-craft-fair/1055975506845276/', 'new_source_domain', 'facebook.com',
              'citations', (SELECT count(*) FROM event_data_citations c WHERE c.event_id = e.id AND c.source_url = 'https://share.google/r7B856ux88SvzrIw6')),
  unixepoch()
FROM events e WHERE e.id = '5ad09007-3212-4bcb-b867-baee763ef51c' AND e.source_url = 'https://share.google/r7B856ux88SvzrIw6';
UPDATE event_data_citations SET source_url = 'https://www.facebook.com/events/31-park-st-gardner-ma/gardner-elks-1426-annual-craft-fair/1055975506845276/'
WHERE event_id = '5ad09007-3212-4bcb-b867-baee763ef51c' AND source_url = 'https://share.google/r7B856ux88SvzrIw6';
UPDATE events SET source_url = 'https://www.facebook.com/events/31-park-st-gardner-ma/gardner-elks-1426-annual-craft-fair/1055975506845276/', source_domain = 'facebook.com'
WHERE id = '5ad09007-3212-4bcb-b867-baee763ef51c' AND source_url = 'https://share.google/r7B856ux88SvzrIw6';

INSERT INTO admin_actions (id, action, actor_user_id, target_type, target_id, payload_json, created_at)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), 'event.source_url_backfill', NULL, 'event', e.id,
  json_object('ticket', 'OPE-1250', 'old_source_url', e.source_url, 'old_source_domain', e.source_domain,
              'new_source_url', 'https://www.newscentermaine.com/article/news/local/207/207-maine-events/maine-organic-farmers-gardeners-association-gears-up-50th-common-ground-country-fair-unity-maine-organic/97-2aa7c1b4-083e-45dd-ae04-c0af248e88f8', 'new_source_domain', 'newscentermaine.com',
              'citations', (SELECT count(*) FROM event_data_citations c WHERE c.event_id = e.id AND c.source_url = 'https://share.google/VrKqiWtBJb2ZuJLOc')),
  unixepoch()
FROM events e WHERE e.id = 'b5ac5b32-845b-497e-bffe-c5446178f9e5' AND e.source_url = 'https://share.google/VrKqiWtBJb2ZuJLOc';
UPDATE event_data_citations SET source_url = 'https://www.newscentermaine.com/article/news/local/207/207-maine-events/maine-organic-farmers-gardeners-association-gears-up-50th-common-ground-country-fair-unity-maine-organic/97-2aa7c1b4-083e-45dd-ae04-c0af248e88f8'
WHERE event_id = 'b5ac5b32-845b-497e-bffe-c5446178f9e5' AND source_url = 'https://share.google/VrKqiWtBJb2ZuJLOc';
UPDATE events SET source_url = 'https://www.newscentermaine.com/article/news/local/207/207-maine-events/maine-organic-farmers-gardeners-association-gears-up-50th-common-ground-country-fair-unity-maine-organic/97-2aa7c1b4-083e-45dd-ae04-c0af248e88f8', source_domain = 'newscentermaine.com'
WHERE id = 'b5ac5b32-845b-497e-bffe-c5446178f9e5' AND source_url = 'https://share.google/VrKqiWtBJb2ZuJLOc';

INSERT INTO admin_actions (id, action, actor_user_id, target_type, target_id, payload_json, created_at)
SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))), 'event.source_url_backfill', NULL, 'event', e.id,
  json_object('ticket', 'OPE-1250', 'old_source_url', e.source_url, 'old_source_domain', e.source_domain,
              'new_source_url', 'https://wgme.com/news/local/cumberland-fair-kicks-off-154th-year-bringing-agriculture-and-entertainment-to-maine', 'new_source_domain', 'wgme.com',
              'citations', (SELECT count(*) FROM event_data_citations c WHERE c.event_id = e.id AND c.source_url = 'https://share.google/dep4eDy9xPosZHWTH')),
  unixepoch()
FROM events e WHERE e.id = 'a4492652-c432-4d84-bda1-d7b43adcf00d' AND e.source_url = 'https://share.google/dep4eDy9xPosZHWTH';
UPDATE event_data_citations SET source_url = 'https://wgme.com/news/local/cumberland-fair-kicks-off-154th-year-bringing-agriculture-and-entertainment-to-maine'
WHERE event_id = 'a4492652-c432-4d84-bda1-d7b43adcf00d' AND source_url = 'https://share.google/dep4eDy9xPosZHWTH';
UPDATE events SET source_url = 'https://wgme.com/news/local/cumberland-fair-kicks-off-154th-year-bringing-agriculture-and-entertainment-to-maine', source_domain = 'wgme.com'
WHERE id = 'a4492652-c432-4d84-bda1-d7b43adcf00d' AND source_url = 'https://share.google/dep4eDy9xPosZHWTH';
