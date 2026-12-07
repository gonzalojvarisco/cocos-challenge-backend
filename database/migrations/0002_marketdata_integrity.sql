ALTER TABLE "marketdata" ALTER COLUMN "instrumentid" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "marketdata" ALTER COLUMN "date" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "marketdata" ADD CONSTRAINT "marketdata_instrumentid_date_key" UNIQUE("instrumentid","date");