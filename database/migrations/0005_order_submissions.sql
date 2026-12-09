CREATE TABLE "order_submissions" (
	"userid" integer NOT NULL,
	"idempotency_key" varchar(255) COLLATE "C" NOT NULL,
	"orderid" integer NOT NULL,
	"amount" numeric(10, 2),
	"status" varchar(20) NOT NULL,
	CONSTRAINT "order_submissions_pkey" PRIMARY KEY("userid","idempotency_key"),
	CONSTRAINT "order_submissions_orderid_key" UNIQUE("orderid"),
	CONSTRAINT "order_submissions_idempotency_key_check" CHECK ("order_submissions"."idempotency_key" ~ '^[A-Za-z0-9._~-]{1,255}$'),
	CONSTRAINT "order_submissions_amount_check" CHECK ("order_submissions"."amount" IS NULL OR ("order_submissions"."amount" > 0 AND "order_submissions"."amount" <> 'NaN'::numeric)),
	CONSTRAINT "order_submissions_status_check" CHECK ("order_submissions"."status" IN ('NEW', 'FILLED', 'REJECTED'))
);
--> statement-breakpoint
ALTER TABLE "order_submissions" ADD CONSTRAINT "order_submissions_userid_orderid_fkey" FOREIGN KEY ("userid","orderid") REFERENCES "public"."orders"("userid","id") ON DELETE no action ON UPDATE no action;