#import <AppKit/AppKit.h>

// Render one subtitle strip on a transparent canvas. FFmpeg scales it to the frame.
static void drawLine(NSString *text, NSRect region, CGFloat size, BOOL secondary) {
    if (!text.length) return;
    NSMutableParagraphStyle *paragraph = [NSMutableParagraphStyle new];
    paragraph.alignment = NSTextAlignmentCenter;
    paragraph.lineBreakMode = NSLineBreakByWordWrapping;
    NSDictionary *attributes;
    NSRect bounds;
    NSStringDrawingOptions options = NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading;
    do {
        attributes = @{ NSFontAttributeName: [NSFont systemFontOfSize:size weight:(secondary ? NSFontWeightRegular : NSFontWeightMedium)],
                        NSForegroundColorAttributeName: secondary ? [NSColor colorWithWhite:0.80 alpha:1] : NSColor.whiteColor,
                        NSParagraphStyleAttributeName: paragraph };
        bounds = [text boundingRectWithSize:NSMakeSize(region.size.width, CGFLOAT_MAX)
                                   options:options attributes:attributes];
        size -= 1;
    } while (bounds.size.height > region.size.height && size > 12);
    region.origin.y += MAX(0, (region.size.height - bounds.size.height) / 2);
    region.size.height = MIN(region.size.height, ceil(bounds.size.height));
    [text drawWithRect:region options:options attributes:attributes];
}

int onebox_caption_png(const char *path, unsigned width, unsigned height, const char *zh, const char *en) {
    @autoreleasepool {
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:width pixelsHigh:height bitsPerSample:8
            samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
            bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        if (!context) return 0;
        [NSGraphicsContext saveGraphicsState];
        @try {
            NSGraphicsContext.currentContext = context;
            NSRectFillUsingOperation(NSMakeRect(0, 0, width, height), NSCompositingOperationClear);
            NSString *top = [NSString stringWithUTF8String:zh];
            NSString *bottom = [NSString stringWithUTF8String:en];
            CGFloat inset = width * 0.04;
            CGFloat lineWidth = width - 2 * inset;
            if (top.length && bottom.length) {
                drawLine(top, NSMakeRect(inset, 54, lineWidth, 44), 34, NO);
                drawLine(bottom, NSMakeRect(inset, 12, lineWidth, 40), 28, YES);
            } else {
                drawLine(top.length ? top : bottom, NSMakeRect(inset, 6, lineWidth, height - 12), 34, NO);
            }
        } @finally {
            [NSGraphicsContext restoreGraphicsState];
        }
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        return [png writeToFile:[NSString stringWithUTF8String:path] atomically:NO];
    }
}
