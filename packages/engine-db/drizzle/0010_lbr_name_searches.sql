CREATE TABLE "ops"."lbr_name_searches" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"term" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"rcs" text,
	"candidates" jsonb,
	"searches" integer DEFAULT 0 NOT NULL,
	"searched_at" timestamp with time zone,
	"decided_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "lbr_name_searches_status_idx" ON "ops"."lbr_name_searches" USING btree ("status");--> statement-breakpoint
CREATE INDEX "lbr_name_searches_term_idx" ON "ops"."lbr_name_searches" USING btree ("term");