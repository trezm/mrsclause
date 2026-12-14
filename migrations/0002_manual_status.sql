-- When an order's status was last set by hand (epoch ms). Emails older than
-- this don't move the order forward again, so a manual correction sticks.
ALTER TABLE orders ADD COLUMN status_set_at INTEGER;
