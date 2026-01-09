CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`key_hash` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	`rate_limit` integer DEFAULT 60 NOT NULL,
	`is_active` integer DEFAULT true NOT NULL
);
