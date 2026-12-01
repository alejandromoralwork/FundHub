ALTER TABLE "providers" ADD COLUMN "data_source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "engine_company_id" text;--> statement-breakpoint
ALTER TABLE "providers" ADD COLUMN "engine_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "providers_engine_company_id_unique" UNIQUE("engine_company_id");