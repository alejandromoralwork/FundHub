CREATE TABLE "ops"."lbr_capture_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"instance_id" text,
	"run_id" integer,
	"round_id" integer,
	"rcs" text,
	"event" text NOT NULL,
	"detail" text,
	"ext_version" text
);
--> statement-breakpoint
CREATE TABLE "ops"."lbr_capture_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" text NOT NULL,
	"round_id" integer,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"stop_reason" text,
	"companies_done" integer DEFAULT 0 NOT NULL,
	"companies_failed" integer DEFAULT 0 NOT NULL,
	"documents_saved" integer DEFAULT 0 NOT NULL,
	"ext_version" text
);
--> statement-breakpoint
ALTER TABLE "ops"."lbr_capture_events" ADD CONSTRAINT "lbr_capture_events_run_id_lbr_capture_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "ops"."lbr_capture_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."lbr_capture_events" ADD CONSTRAINT "lbr_capture_events_round_id_lbr_capture_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "ops"."lbr_capture_rounds"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ops"."lbr_capture_runs" ADD CONSTRAINT "lbr_capture_runs_round_id_lbr_capture_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "ops"."lbr_capture_rounds"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lbr_capture_events_at_idx" ON "ops"."lbr_capture_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "lbr_capture_events_rcs_idx" ON "ops"."lbr_capture_events" USING btree ("rcs");--> statement-breakpoint
CREATE INDEX "lbr_capture_events_run_idx" ON "ops"."lbr_capture_events" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "lbr_capture_runs_instance_idx" ON "ops"."lbr_capture_runs" USING btree ("instance_id","started_at");--> statement-breakpoint
CREATE INDEX "lbr_capture_runs_round_idx" ON "ops"."lbr_capture_runs" USING btree ("round_id");