#import <AppKit/AppKit.h>

// Render a transparent subtitle strip at a fixed resolution. FFmpeg scales it to the frame.
static void drawLine(NSString *text, NSRect region, CGFloat size) {
    if (!text.length) return;
    NSMutableParagraphStyle *paragraph = [NSMutableParagraphStyle new];
    paragraph.alignment = NSTextAlignmentCenter;
    paragraph.lineBreakMode = NSLineBreakByWordWrapping;
    NSDictionary *attributes;
    NSRect bounds;
    NSStringDrawingOptions options = NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading;
    do {
        attributes = @{ NSFontAttributeName: [NSFont systemFontOfSize:size weight:NSFontWeightMedium],
                        NSForegroundColorAttributeName: NSColor.whiteColor,
                        NSParagraphStyleAttributeName: paragraph };
        bounds = [text boundingRectWithSize:NSMakeSize(region.size.width, CGFLOAT_MAX)
                                   options:options attributes:attributes];
        size -= 1;
    } while (bounds.size.height > region.size.height && size > 12);
    region.origin.y += MAX(0, (region.size.height - bounds.size.height) / 2);
    region.size.height = MIN(region.size.height, ceil(bounds.size.height));
    [text drawWithRect:region options:options attributes:attributes];
}

int onebox_caption_png(const char *path, const char *zh, const char *en) {
    @autoreleasepool {
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:1280 pixelsHigh:144 bitsPerSample:8
            samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
            bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        if (!context) return 0;
        [NSGraphicsContext saveGraphicsState];
        @try {
            NSGraphicsContext.currentContext = context;
            NSRectFillUsingOperation(NSMakeRect(0, 0, 1280, 144), NSCompositingOperationClear);
            NSString *top = [NSString stringWithUTF8String:zh];
            NSString *bottom = [NSString stringWithUTF8String:en];
            if (top.length || bottom.length) {
                BOOL dual = top.length && bottom.length;
                [[NSColor colorWithWhite:0 alpha:0.68] setFill];
                NSRectFill(NSMakeRect(0, 0, 1280, dual ? 144 : 84));
                if (dual) {
                    drawLine(top, NSMakeRect(40, 72, 1200, 68), 38);
                    drawLine(bottom, NSMakeRect(40, 4, 1200, 68), 32);
                } else {
                    drawLine(top.length ? top : bottom, NSMakeRect(40, 4, 1200, 76), 38);
                }
            }
        } @finally {
            [NSGraphicsContext restoreGraphicsState];
        }
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        return [png writeToFile:[NSString stringWithUTF8String:path] atomically:NO];
    }
}
