INSERT INTO "PayrollPeriod" (id,label,"from","to",cutoff,closed)
VALUES ('00000000-0000-4000-8000-000000000101','synthetic historical','2026-01-01','2026-01-31','2026-01-31',true);
INSERT INTO "PayrollRun" (id,"periodId",status,"idempotencyKey",log,"employeeCount",gross,deductions,net)
VALUES ('00000000-0000-4000-8000-000000000102','00000000-0000-4000-8000-000000000101','RELEASED','synthetic-upgrade-fixture',ARRAY['synthetic historical evidence'],1,1000.00,100.00,900.00);
