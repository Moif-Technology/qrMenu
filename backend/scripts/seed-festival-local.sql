/* =====================================================================
   LOCAL TEST DATA ONLY - festival (station 20) setup for the QR menu
   Dine in / Take away flow. Run against the local MOIF\SQLEXPRESS2019
   Moifcore, never production:

     sqlcmd -S MOIF\SQLEXPRESS2019 -U sa -P <pw> -d Moifcore -i backend\scripts\seed-festival-local.sql

   Safe to re-run (every insert checks first). In production the POS team
   creates the station, areas, tables and prices from the POS instead.
   Undo: see the CLEANUP block at the bottom.
   ===================================================================== */
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRAN;

DECLARE @Station BIGINT = 20;
DECLARE @Now DATETIME = GETDATE();

/* 1. Station 20 "Zayed Festival" (copied from station 10) */
IF NOT EXISTS (SELECT 1 FROM dbo.INVStationMaster WHERE StationID = @Station)
  INSERT INTO dbo.INVStationMaster (StationID, StationName, ContactPerson, Address, Telephone, Fax, LocationCode,
    ReportHeaderImage, ReportFooterImage, AgentID, BankCode, CrBy, CrOn, ModBy, ModOn, VanNo, LocationType, Route,
    DeliveryBoyID, SalesManID, DriverID, Location, StationCode, Port0, Port1, Port2)
  SELECT TOP 1 @Station, 'Zayed Festival', ContactPerson, Address, Telephone, Fax, LocationCode,
    ReportHeaderImage, ReportFooterImage, AgentID, BankCode, 'SEED', @Now, 'SEED', @Now, VanNo, LocationType, Route,
    DeliveryBoyID, SalesManID, DriverID, Location, 'ZF', Port0, Port1, Port2
  FROM dbo.INVStationMaster WHERE StationID = 10;

/* 2. Areas: festival dine-in (tables) + festival take away (no tables) */
DECLARE @NextArea BIGINT = (SELECT MAX(v) FROM (VALUES
  ((SELECT MAX(AreaID) FROM dbo.AreaMaster)),
  ((SELECT ControlValue FROM dbo.IDControlManager WHERE ControlName = 'AreaMaster'))) t(v));

IF NOT EXISTS (SELECT 1 FROM dbo.AreaMaster WHERE AreaName = 'ZAYED DINE IN')
BEGIN
  SET @NextArea = @NextArea + 1;
  INSERT INTO dbo.AreaMaster (AreaID, AreaName, TableCreationType, SupplyType, CrBy, CrOn, ModBy, ModOn, KotPrefix,
    AreaNameArabic, UploadStatus, ServerStatus, StationID, IsTabletShow, PriceLevel)
  VALUES (@NextArea, 'ZAYED DINE IN', 0, 'DINE IN', 'SEED', @Now, 'SEED', @Now, 'ZD',
    N'زايد - تناول هنا', 'PENDING', 'PENDING', @Station, 1, 'Price Level 1');
END

IF NOT EXISTS (SELECT 1 FROM dbo.AreaMaster WHERE AreaName = 'ZAYED TAKE AWAY')
BEGIN
  SET @NextArea = @NextArea + 1;
  INSERT INTO dbo.AreaMaster (AreaID, AreaName, TableCreationType, SupplyType, CrBy, CrOn, ModBy, ModOn, KotPrefix,
    AreaNameArabic, UploadStatus, ServerStatus, StationID, IsTabletShow, PriceLevel)
  VALUES (@NextArea, 'ZAYED TAKE AWAY', 1, 'PARCEL', 'SEED', @Now, 'SEED', @Now, 'ZT',
    N'زايد - سفري', 'PENDING', 'PENDING', @Station, 1, 'Price Level 1');
END

UPDATE dbo.IDControlManager SET ControlValue = (SELECT MAX(AreaID) FROM dbo.AreaMaster)
WHERE ControlName = 'AreaMaster' AND ControlValue < (SELECT MAX(AreaID) FROM dbo.AreaMaster);

/* 3. Tables 1-8 in ZAYED DINE IN */
DECLARE @DineArea BIGINT = (SELECT AreaID FROM dbo.AreaMaster WHERE AreaName = 'ZAYED DINE IN');
DECLARE @NextTable BIGINT = (SELECT MAX(v) FROM (VALUES
  ((SELECT MAX(TableID) FROM dbo.TableMaster)),
  ((SELECT ControlValue FROM dbo.IDControlManager WHERE ControlName = 'TableMaster'))) t(v));
DECLARE @n INT = 1;
WHILE @n <= 8
BEGIN
  IF NOT EXISTS (SELECT 1 FROM dbo.TableMaster WHERE AreaId = @DineArea AND TableNO = @n)
  BEGIN
    SET @NextTable = @NextTable + 1;
    INSERT INTO dbo.TableMaster (TableID, AreaId, TableNO, TableName, WaiterID, NoOfChairs, CrBy, CrOn, ModBy, ModOn,
      ServerStatus, StationID, TableNameArabic, UploadStatus, TableFormat)
    SELECT TOP 1 @NextTable, @DineArea, @n, CONCAT('Z', @n), 0, 4, 'SEED', @Now, 'SEED', @Now,
      ServerStatus, @Station, CONCAT(N'ز', @n), UploadStatus, TableFormat
    FROM dbo.TableMaster ORDER BY TableID;
  END
  SET @n = @n + 1;
END

UPDATE dbo.IDControlManager SET ControlValue = (SELECT MAX(TableID) FROM dbo.TableMaster)
WHERE ControlName = 'TableMaster' AND ControlValue < (SELECT MAX(TableID) FROM dbo.TableMaster);

/* 4. Festival menu: 5 dishes with station 20 prices (ex-VAT price + 5% VAT).
      Restaurant prices stay as they are; the festival menu shows only these. */
DECLARE @Menu TABLE (ProductID BIGINT, UnitPrice DECIMAL(18,2), Tax1Amount DECIMAL(18,2));
INSERT INTO @Menu VALUES
  (10000000004460, 35.00, 1.75),  -- PALERMO MARGHERITA  (restaurant 39.00)
  (10000000004494, 28.00, 1.40),  -- FATTOUSH SALAD      (restaurant 30.00)
  (10000000004889, 15.00, 0.75),  -- 1 SCOOP ICE CREAM   (same)
  (10000000004628, 18.00, 0.90),  -- AMERICANO           (restaurant 22.00)
  (10000000004613, 35.00, 1.75);  -- AMALFI PASSION      (restaurant 39.00)

INSERT INTO dbo.QrProductChild (ProductID, StationID, UnitPrice, Tax1Amount, Tax2Amount, PackQty, IsActive, CrOn, ModOn, CrBy, ModBy)
SELECT m.ProductID, @Station, m.UnitPrice, m.Tax1Amount, 0, 1, 1, @Now, @Now, 'SEED', 'SEED'
FROM @Menu m
WHERE EXISTS (SELECT 1 FROM dbo.QrProductMaster p WHERE p.ProductID = m.ProductID)
  AND NOT EXISTS (SELECT 1 FROM dbo.QrProductChild c WHERE c.ProductID = m.ProductID AND c.StationID = @Station);

/* 5. Guests can order (admin setting "Ordering enabled") */
IF EXISTS (SELECT 1 FROM dbo.QrAppSettings WHERE SettingKey = 'OrderingEnabled')
  UPDATE dbo.QrAppSettings SET SettingValue = '1' WHERE SettingKey = 'OrderingEnabled';
ELSE
  INSERT INTO dbo.QrAppSettings (SettingKey, SettingValue) VALUES ('OrderingEnabled', '1');

COMMIT;

/* Summary */
SELECT 'station' AS what, CAST(StationID AS VARCHAR(20)) AS id, StationName AS name FROM dbo.INVStationMaster WHERE StationID = @Station
UNION ALL SELECT 'area', CAST(AreaID AS VARCHAR(20)), CONCAT(AreaName, ' (', KotPrefix, ')') FROM dbo.AreaMaster WHERE StationID = @Station
UNION ALL SELECT 'tables', CAST(COUNT(*) AS VARCHAR(20)), 'in ZAYED DINE IN' FROM dbo.TableMaster WHERE StationID = @Station
UNION ALL SELECT 'menu', CAST(COUNT(*) AS VARCHAR(20)), 'dishes priced for station 20' FROM dbo.QrProductChild WHERE StationID = @Station;

/* ---------------------------------------------------------------------
   CLEANUP (run by hand to remove the festival test data):

   UPDATE dbo.KOTMaster SET KotStatus = 'CANCELLED'
     WHERE StationID = 20 AND KotStatus <> 'CANCELLED';
   DELETE FROM dbo.QrProductChild WHERE StationID = 20 AND CrBy = 'SEED';
   DELETE FROM dbo.TableMaster   WHERE StationID = 20 AND CrBy = 'SEED';
   DELETE FROM dbo.AreaMaster    WHERE StationID = 20 AND CrBy = 'SEED';
   DELETE FROM dbo.INVStationMaster WHERE StationID = 20 AND CrBy = 'SEED';
   --------------------------------------------------------------------- */
