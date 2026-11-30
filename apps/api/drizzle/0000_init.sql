CREATE TABLE "analytics_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"report_id" uuid NOT NULL,
	"url" text NOT NULL,
	"http_status" integer,
	"vitals" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"score" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"browsers" text[] NOT NULL,
	"max_pages" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"summary" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer
);
--> statement-breakpoint
CREATE TABLE "compare_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"browsers" text[] NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"snapshot" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "grids" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"registration_secret" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"compare_group_id" uuid,
	"test_id" uuid,
	"url" text NOT NULL,
	"browser" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"duration_ms" integer
);
--> statement-breakpoint
CREATE TABLE "repair_feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"test_id" uuid NOT NULL,
	"step_id" text NOT NULL,
	"run_id" uuid,
	"user_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"previous" jsonb,
	"suggested" jsonb,
	"suggested_fingerprint" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "suites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"test_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"browsers" text[] DEFAULT '{chrome}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_settings" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "test_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"test_id" uuid,
	"suite_id" uuid,
	"batch_id" uuid,
	"test_name" text NOT NULL,
	"test_version" integer NOT NULL,
	"test_snapshot" jsonb NOT NULL,
	"browser" text NOT NULL,
	"engine" text DEFAULT 'playwright' NOT NULL,
	"grid_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"strict_passed" boolean,
	"attempts" integer DEFAULT 0 NOT NULL,
	"step_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"failure_class" text,
	"error" text,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"start_url" text NOT NULL,
	"viewport" jsonb,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"use_session_state" boolean DEFAULT false NOT NULL,
	"session_state" "bytea",
	"session_state_saved_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "visual_baselines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"url" text NOT NULL,
	"browser" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"full_page" boolean DEFAULT false NOT NULL,
	"image_key" text NOT NULL,
	"approved_by" uuid NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "visual_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"url" text NOT NULL,
	"browsers" text[] NOT NULL,
	"resolutions" jsonb NOT NULL,
	"full_page" boolean DEFAULT false NOT NULL,
	"delay_ms" integer DEFAULT 0 NOT NULL,
	"tolerance" double precision DEFAULT 0.1 NOT NULL,
	"reference_browser" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer
);
--> statement-breakpoint
CREATE TABLE "visual_shots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"browser" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"image_key" text,
	"image_width" integer,
	"image_height" integer,
	"baseline_id" uuid,
	"diff_key" text,
	"mismatch_pct" double precision,
	"ref_diff_key" text,
	"ref_mismatch_pct" double precision,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analytics_pages" ADD CONSTRAINT "analytics_pages_report_id_analytics_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."analytics_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_runs" ADD CONSTRAINT "test_runs_test_id_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."tests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visual_shots" ADD CONSTRAINT "visual_shots_run_id_visual_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."visual_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analytics_pages_report_idx" ON "analytics_pages" USING btree ("report_id");--> statement-breakpoint
CREATE INDEX "analytics_reports_tenant_idx" ON "analytics_reports" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "compare_groups_tenant_idx" ON "compare_groups" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "live_sessions_tenant_idx" ON "live_sessions" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "test_runs_tenant_idx" ON "test_runs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "test_runs_test_idx" ON "test_runs" USING btree ("test_id","created_at");--> statement-breakpoint
CREATE INDEX "tests_tenant_idx" ON "tests" USING btree ("tenant_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "visual_baselines_key" ON "visual_baselines" USING btree ("tenant_id","url","browser","width","height","full_page");--> statement-breakpoint
CREATE INDEX "visual_runs_tenant_idx" ON "visual_runs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "visual_shots_run_idx" ON "visual_shots" USING btree ("run_id");