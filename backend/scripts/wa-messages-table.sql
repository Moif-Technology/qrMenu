/* WhatsApp Cloud API message log (Moifcore). Run once per database:
     sqlcmd -S <server> -U sa -P <pw> -d Moifcore -i backend\scripts\wa-messages-table.sql
   Holds every message we send ("order ready" templates, admin replies) and
   every message customers send us (webhook), plus delivery/read status.
   Safe to re-run. */
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
IF OBJECT_ID('dbo.WaMessages', 'U') IS NULL
BEGIN
  CREATE TABLE dbo.WaMessages (
    ID            INT IDENTITY(1,1) PRIMARY KEY,
    Direction     VARCHAR(3)     NOT NULL,          -- 'out' | 'in'
    Kind          VARCHAR(30)    NULL,              -- 'order_ready' | 'order_preparing' | 'reply' | NULL (incoming)
    Phone         VARCHAR(25)    NOT NULL,          -- digits only, with country code (9715...)
    CustomerName  NVARCHAR(100)  NULL,
    Body          NVARCHAR(2000) NULL,
    KotMasterID   BIGINT         NULL,
    OrderNo       VARCHAR(20)    NULL,
    WaMessageId   VARCHAR(128)   NULL,              -- id from Meta
    Status        VARCHAR(20)    NOT NULL,          -- sending | sent | delivered | read | failed | received
    Error         NVARCHAR(500)  NULL,
    ReadByAdmin   BIT            NOT NULL DEFAULT 0,
    CreatedAt     DATETIME       NOT NULL DEFAULT GETDATE(),
    UpdatedAt     DATETIME       NULL
  );
END
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_WaMessages_Phone')
  CREATE INDEX IX_WaMessages_Phone ON dbo.WaMessages (Phone, CreatedAt);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_WaMessages_WaMessageId')
  CREATE INDEX IX_WaMessages_WaMessageId ON dbo.WaMessages (WaMessageId);
-- One "order ready" message per order, even if two backend instances poll at once.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_WaMessages_OrderReady')
  CREATE UNIQUE INDEX UX_WaMessages_OrderReady ON dbo.WaMessages (KotMasterID) WHERE Kind = 'order_ready';
-- Same for the "in the kitchen" message.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_WaMessages_OrderPreparing')
  CREATE UNIQUE INDEX UX_WaMessages_OrderPreparing ON dbo.WaMessages (KotMasterID) WHERE Kind = 'order_preparing';
