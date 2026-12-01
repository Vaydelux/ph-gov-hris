DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM "PayrollRun" WHERE id='00000000-0000-4000-8000-000000000102' AND status='RELEASED' AND net=900.00 AND gross=1000.00 AND deductions=100.00 AND log=ARRAY['synthetic historical evidence']) THEN
  RAISE EXCEPTION 'Historical fixture changed during upgrade';
 END IF;
 IF (SELECT COUNT(*) FROM "LoanReceipt")<>0 THEN RAISE EXCEPTION 'Receipt history must not be invented'; END IF;
END $$;
