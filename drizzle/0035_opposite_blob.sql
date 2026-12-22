CREATE TABLE "ibrahim"."support_case_counters" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"next" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_case_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"type" text NOT NULL,
	"actor_id" uuid,
	"actor_name" text DEFAULT '' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_case_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"kind" text DEFAULT 'related' NOT NULL,
	"target_type" text DEFAULT 'case' NOT NULL,
	"target_id" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_case_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"direction" text DEFAULT 'internal' NOT NULL,
	"author_type" text DEFAULT 'agent' NOT NULL,
	"author_id" uuid,
	"author_name" text DEFAULT '' NOT NULL,
	"body" text NOT NULL,
	"channel" text DEFAULT 'manual' NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_case_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"priority" text DEFAULT 'P3' NOT NULL,
	"assignee_id" uuid,
	"due_at" timestamp with time zone,
	"depends_on" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"completed_by" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_cases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"type" text DEFAULT 'ticket' NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"priority" text DEFAULT 'P3' NOT NULL,
	"severity" text DEFAULT 'medium' NOT NULL,
	"channel" text DEFAULT 'manual' NOT NULL,
	"customer_id" uuid,
	"contact_id" uuid,
	"application_id" uuid,
	"service_id" uuid,
	"assignee_id" uuid,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sla_policy_id" uuid,
	"first_response_due_at" timestamp with time zone,
	"resolution_due_at" timestamp with time zone,
	"first_response_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"resolution_summary" text DEFAULT '' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_contacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"role" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_customers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"company" text,
	"external_id" text,
	"tier" text DEFAULT 'standard' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ibrahim"."support_sla_policies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"targets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "support_case_events_case_created_idx" ON "ibrahim"."support_case_events" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE INDEX "support_case_links_case_idx" ON "ibrahim"."support_case_links" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE INDEX "support_case_messages_case_created_idx" ON "ibrahim"."support_case_messages" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE INDEX "support_case_tasks_case_created_idx" ON "ibrahim"."support_case_tasks" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "support_cases_ws_number_idx" ON "ibrahim"."support_cases" USING btree ("workspace_id","number");--> statement-breakpoint
CREATE INDEX "support_cases_ws_created_idx" ON "ibrahim"."support_cases" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "support_cases_ws_status_idx" ON "ibrahim"."support_cases" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "support_cases_ws_assignee_idx" ON "ibrahim"."support_cases" USING btree ("workspace_id","assignee_id");--> statement-breakpoint
CREATE INDEX "support_cases_ws_customer_idx" ON "ibrahim"."support_cases" USING btree ("workspace_id","customer_id");--> statement-breakpoint
CREATE INDEX "support_contacts_customer_idx" ON "ibrahim"."support_contacts" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "support_customers_ws_created_idx" ON "ibrahim"."support_customers" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "support_customers_ws_email_idx" ON "ibrahim"."support_customers" USING btree ("workspace_id","email");--> statement-breakpoint
CREATE INDEX "support_sla_policies_ws_idx" ON "ibrahim"."support_sla_policies" USING btree ("workspace_id","created_at");