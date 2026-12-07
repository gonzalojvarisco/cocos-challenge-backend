ALTER TABLE "orders" ALTER COLUMN "instrumentid" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "userid" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "size" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "price" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "type" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "side" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "status" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "datetime" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "orders_userid_datetime_id_idx" ON "orders" USING btree ("userid","datetime","id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_side_check" CHECK ("orders"."side" IN ('BUY', 'SELL', 'CASH_IN', 'CASH_OUT'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_type_check" CHECK ("orders"."type" IN ('MARKET', 'LIMIT'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_status_check" CHECK ("orders"."status" IN ('NEW', 'FILLED', 'REJECTED', 'CANCELLED'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_size_check" CHECK ("orders"."size" > 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_price_check" CHECK ("orders"."price" > 0);