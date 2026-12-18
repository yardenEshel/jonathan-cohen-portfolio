-- Featured items get a taller, dominant row; crop is a non-destructive frame {x,y,w,h} in fractions.
ALTER TABLE items ADD COLUMN featured INT NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN crop TEXT;
